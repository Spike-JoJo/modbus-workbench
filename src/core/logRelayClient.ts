import type { LogRelayConfig, LogRelayServerStatus } from '../types/logRelay';
import type { LogEntry } from '../types/serial';
import { stripAnsi } from './ansiParser';
import { bytesToHex } from './modbusRtu';

const STORAGE_KEY = 'aevac_modbus_log_relay_v1';
const MAX_PENDING_LINES = 2000;
const FLUSH_DELAY_MS = 25;
const FLUSH_BATCH_SIZE = 100;
const IMMEDIATE_FLUSH_THRESHOLD = 32;
const ERROR_BACKOFF_MS = 1500;

export const DEFAULT_STANDALONE_API_URL = 'http://127.0.0.1:5179';

export function getDefaultLogRelayConfig(): LogRelayConfig {
  return {
    apiBaseUrl: '',
    host: '127.0.0.1',
    port: 19000,
    includeTimestamp: true,
    stripAnsi: true,
    includeParseFail: true,
    includeSystem: false,
    replayLines: 0,
  };
}

export function getEmptyRelayStatus(config?: Partial<LogRelayConfig>): LogRelayServerStatus {
  return {
    running: false,
    host: config?.host ?? '127.0.0.1',
    port: config?.port ?? 19000,
    clientCount: 0,
    tcpClientCount: 0,
    httpClientCount: 0,
    forwardedCount: 0,
    droppedCount: 0,
    recentCount: 0,
    replayLines: config?.replayLines ?? 0,
    startedAt: null,
    lastForwardAt: null,
    lastError: null,
  };
}

export function loadLogRelayConfig(): LogRelayConfig {
  const def = getDefaultLogRelayConfig();
  if (typeof localStorage === 'undefined') return def;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return def;
    const parsed = JSON.parse(raw) as Partial<LogRelayConfig>;
    const port = Number(parsed.port);
    const replayLines = Number(parsed.replayLines);
    return {
      apiBaseUrl: typeof parsed.apiBaseUrl === 'string' ? parsed.apiBaseUrl : def.apiBaseUrl,
      host: parsed.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : def.port,
      includeTimestamp:
        typeof parsed.includeTimestamp === 'boolean' ? parsed.includeTimestamp : def.includeTimestamp,
      stripAnsi: typeof parsed.stripAnsi === 'boolean' ? parsed.stripAnsi : def.stripAnsi,
      includeParseFail:
        typeof parsed.includeParseFail === 'boolean' ? parsed.includeParseFail : def.includeParseFail,
      includeSystem:
        typeof parsed.includeSystem === 'boolean' ? parsed.includeSystem : def.includeSystem,
      replayLines:
        Number.isInteger(replayLines) && replayLines >= 0 && replayLines <= 500
          ? replayLines
          : def.replayLines,
    };
  } catch {
    return def;
  }
}

export function saveLogRelayConfig(config: LogRelayConfig): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // ignore storage quota errors
  }
}

export function normalizeApiBaseUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export function buildRelayEndpoint(apiBaseUrl: string, subpath: string): string {
  const base = normalizeApiBaseUrl(apiBaseUrl);
  const path = subpath.startsWith('/') ? subpath : `/${subpath}`;
  return `${base}/api/log-relay${path}`;
}

export function getDisplayApiOrigin(apiBaseUrl: string): string {
  const normalized = normalizeApiBaseUrl(apiBaseUrl);
  if (normalized) return normalized;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return 'http://127.0.0.1:5178';
}

export function formatRelayTimestamp(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export type RelayFormatOptions = Pick<
  LogRelayConfig,
  'includeTimestamp' | 'stripAnsi' | 'includeParseFail' | 'includeSystem'
>;

export function formatLogEntryForRelay(entry: LogEntry, options: RelayFormatOptions): string | null {
  if (entry.source === 'system' && !options.includeSystem) return null;
  if (entry.source === 'parse_fail' && !options.includeParseFail) return null;

  const prefix = options.includeTimestamp ? `[${formatRelayTimestamp(entry.timestamp)}] ` : '';
  const tag =
    entry.source === 'parse_fail'
      ? '[PARSE_FAIL] '
      : entry.source === 'system'
        ? '[SYS] '
        : '';

  const rawBody = entry.text.replace(/\r?\n$/, '');
  const body = options.stripAnsi ? stripAnsi(rawBody) : rawBody;
  const hexSuffix =
    entry.source === 'parse_fail' && entry.rawBytes.length > 0
      ? ` [HEX: ${bytesToHex(entry.rawBytes)}]`
      : '';

  return `${prefix}${tag}${body}${hexSuffix}`;
}

interface RelayApiResponse {
  ok?: boolean;
  available?: boolean;
  error?: string;
  status?: LogRelayServerStatus;
  accepted?: number;
  clientCount?: number;
  forwardedCount?: number;
}

async function parseJsonResponse(res: Response): Promise<RelayApiResponse | null> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return null;
  }
  try {
    return (await res.json()) as RelayApiResponse;
  } catch {
    return null;
  }
}

export interface LogRelayBridgeCallbacks {
  onPushStats?: (stats: { clientCount: number; forwardedCount: number }) => void;
  onPushError?: (message: string) => void;
}

/**
 * 浏览器端异步日志转发桥：
 * - 通过微批量串行 POST 将串口日志推送到本地转发服务，严格保持日志行顺序；
 * - 队列设有上限，服务不可达时自动限流退避，绝不阻塞 Web Serial 读循环或界面渲染。
 */
export class LogRelayBridge {
  private config: LogRelayConfig;
  private active = false;
  private pendingLines: string[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private disposed = false;
  private readonly fetchImpl: typeof fetch;
  private readonly callbacks: LogRelayBridgeCallbacks;

  constructor(
    config: LogRelayConfig,
    callbacks: LogRelayBridgeCallbacks = {},
    fetchImpl: typeof fetch = (...args) => fetch(...args)
  ) {
    this.config = { ...config };
    this.callbacks = callbacks;
    this.fetchImpl = fetchImpl;
  }

  setConfig(config: LogRelayConfig): void {
    this.config = { ...config };
  }

  setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.clearPendingQueue();
    }
  }

  isActive(): boolean {
    return this.active;
  }

  getPendingCount(): number {
    return this.pendingLines.length;
  }

  enqueue(entry: LogEntry): void {
    if (this.disposed || !this.active) return;
    const formatted = formatLogEntryForRelay(entry, this.config);
    if (formatted === null) return;

    this.pendingLines.push(formatted);
    if (this.pendingLines.length > MAX_PENDING_LINES) {
      this.pendingLines.splice(0, this.pendingLines.length - MAX_PENDING_LINES);
    }

    if (this.pendingLines.length >= IMMEDIATE_FLUSH_THRESHOLD) {
      this.scheduleFlush(0);
    } else if (!this.inFlight && this.flushTimer === null) {
      this.scheduleFlush(FLUSH_DELAY_MS);
    }
  }

  async fetchStatus(apiBaseUrl = this.config.apiBaseUrl): Promise<{
    available: boolean;
    status: LogRelayServerStatus | null;
    error: string | null;
  }> {
    try {
      const res = await this.fetchImpl(buildRelayEndpoint(apiBaseUrl, '/status'), {
        method: 'GET',
        cache: 'no-store',
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || !data?.ok || !data.available || !data.status) {
        return {
          available: false,
          status: null,
          error: data?.error ?? null,
        };
      }
      return {
        available: true,
        status: data.status,
        error: null,
      };
    } catch {
      return {
        available: false,
        status: null,
        error: null,
      };
    }
  }

  async start(config: LogRelayConfig): Promise<LogRelayServerStatus> {
    this.config = { ...config };
    const res = await this.fetchImpl(buildRelayEndpoint(config.apiBaseUrl, '/start'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: config.host,
        port: config.port,
        replayLines: config.replayLines,
      }),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok || !data?.ok || !data.status) {
      throw new Error(data?.error ?? `启动日志转发失败 (HTTP ${res.status})`);
    }
    this.active = data.status.running;
    return data.status;
  }

  async stop(apiBaseUrl = this.config.apiBaseUrl): Promise<LogRelayServerStatus> {
    this.active = false;
    this.clearPendingQueue();
    const res = await this.fetchImpl(buildRelayEndpoint(apiBaseUrl, '/stop'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await parseJsonResponse(res);
    if (!res.ok || !data?.ok || !data.status) {
      throw new Error(data?.error ?? `停止日志转发失败 (HTTP ${res.status})`);
    }
    return data.status;
  }

  async clearRemoteBuffer(apiBaseUrl = this.config.apiBaseUrl): Promise<LogRelayServerStatus> {
    const res = await this.fetchImpl(buildRelayEndpoint(apiBaseUrl, '/clear'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await parseJsonResponse(res);
    if (!res.ok || !data?.ok || !data.status) {
      throw new Error(data?.error ?? `清空远程缓存失败 (HTTP ${res.status})`);
    }
    return data.status;
  }

  async flushNow(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.pumpFlush();
  }

  dispose(): void {
    this.disposed = true;
    this.active = false;
    this.clearPendingQueue();
  }

  private clearPendingQueue(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingLines = [];
  }

  private scheduleFlush(delayMs: number): void {
    if (this.disposed || this.inFlight) return;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.pumpFlush();
    }, delayMs);
  }

  private async pumpFlush(): Promise<void> {
    if (this.disposed || !this.active || this.inFlight || this.pendingLines.length === 0) {
      return;
    }

    this.inFlight = true;
    const batch = this.pendingLines.splice(0, FLUSH_BATCH_SIZE);

    try {
      const res = await this.fetchImpl(buildRelayEndpoint(this.config.apiBaseUrl, '/push'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lines: batch }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error ?? `转发推送失败 (HTTP ${res.status})`);
      }
      if (
        typeof data.clientCount === 'number' &&
        typeof data.forwardedCount === 'number'
      ) {
        this.callbacks.onPushStats?.({
          clientCount: data.clientCount,
          forwardedCount: data.forwardedCount,
        });
      }
      this.inFlight = false;
      if (this.active && this.pendingLines.length > 0) {
        void this.pumpFlush();
      }
    } catch (err) {
      this.inFlight = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onPushError?.(msg);
      if (this.active && this.pendingLines.length > 0) {
        this.scheduleFlush(ERROR_BACKOFF_MS);
      }
    }
  }
}
