import { describe, expect, it, vi } from 'vitest';
import {
  buildRelayEndpoint,
  formatLogEntryForRelay,
  getDefaultLogRelayConfig,
  LogRelayBridge,
  normalizeApiBaseUrl,
} from './logRelayClient';
import type { LogEntry } from '../types/serial';

function makeLogEntry(overrides: Partial<LogEntry> = {}): LogEntry {
  const text = overrides.text ?? '\x1b[32m[I/chg]\x1b[0m CP=12.0V\r\n';
  return {
    id: 1,
    timestamp: new Date(2026, 11, 18, 12, 34, 56, 78).getTime(),
    source: 'device',
    text,
    rawBytes: overrides.rawBytes ?? new TextEncoder().encode(text),
    ...overrides,
  };
}

describe('logRelayClient formatting & URL helpers', () => {
  it('formats device logs with timestamp and ANSI stripping by default', () => {
    const entry = makeLogEntry();
    const line = formatLogEntryForRelay(entry, {
      includeTimestamp: true,
      stripAnsi: true,
      includeParseFail: true,
      includeSystem: false,
    });
    expect(line).toBe('[12:34:56.078] [I/chg] CP=12.0V');
  });

  it('preserves ANSI escape sequences and omits timestamp when configured', () => {
    const entry = makeLogEntry();
    const line = formatLogEntryForRelay(entry, {
      includeTimestamp: false,
      stripAnsi: false,
      includeParseFail: true,
      includeSystem: false,
    });
    expect(line).toBe('\x1b[32m[I/chg]\x1b[0m CP=12.0V');
  });

  it('filters system and parse_fail entries according to options and appends HEX for parse_fail', () => {
    const sysEntry = makeLogEntry({ source: 'system', text: '串口已连接' });
    expect(
      formatLogEntryForRelay(sysEntry, {
        includeTimestamp: false,
        stripAnsi: true,
        includeParseFail: true,
        includeSystem: false,
      })
    ).toBeNull();
    expect(
      formatLogEntryForRelay(sysEntry, {
        includeTimestamp: false,
        stripAnsi: true,
        includeParseFail: true,
        includeSystem: true,
      })
    ).toBe('[SYS] 串口已连接');

    const pfEntry = makeLogEntry({
      source: 'parse_fail',
      text: 'bad',
      rawBytes: new Uint8Array([0x01, 0x03, 0xff]),
    });
    expect(
      formatLogEntryForRelay(pfEntry, {
        includeTimestamp: false,
        stripAnsi: true,
        includeParseFail: false,
        includeSystem: false,
      })
    ).toBeNull();
    expect(
      formatLogEntryForRelay(pfEntry, {
        includeTimestamp: false,
        stripAnsi: true,
        includeParseFail: true,
        includeSystem: false,
      })
    ).toBe('[PARSE_FAIL] bad [HEX: 01 03 FF]');
  });

  it('normalizes relay API URLs for same-origin and standalone servers', () => {
    expect(normalizeApiBaseUrl('')).toBe('');
    expect(buildRelayEndpoint('', '/status')).toBe('/api/log-relay/status');
    expect(normalizeApiBaseUrl('127.0.0.1:5179/')).toBe('http://127.0.0.1:5179');
    expect(buildRelayEndpoint('http://127.0.0.1:5179/', 'push')).toBe(
      'http://127.0.0.1:5179/api/log-relay/push'
    );
  });
});

describe('LogRelayBridge', () => {
  it('batches and forwards logs only while active and handles push failures safely', async () => {
    const pushedBatches: string[][] = [];
    const onPushStats = vi.fn();
    const onPushError = vi.fn();

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/push')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { lines: string[] };
        pushedBatches.push(body.lines);
        return new Response(
          JSON.stringify({ ok: true, accepted: body.lines.length, clientCount: 2, forwardedCount: body.lines.length }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    });

    const cfg = { ...getDefaultLogRelayConfig(), includeTimestamp: false };
    const bridge = new LogRelayBridge(cfg, { onPushStats, onPushError }, mockFetch as typeof fetch);

    // 未激活时入队应直接忽略
    bridge.enqueue(makeLogEntry({ text: 'ignored\r\n' }));
    expect(bridge.getPendingCount()).toBe(0);

    // 激活后批量转发
    bridge.setActive(true);
    bridge.enqueue(makeLogEntry({ text: 'line-1\r\n' }));
    bridge.enqueue(makeLogEntry({ text: 'line-2\r\n' }));
    await bridge.flushNow();

    expect(pushedBatches).toEqual([['line-1', 'line-2']]);
    expect(onPushStats).toHaveBeenCalledWith({ clientCount: 2, forwardedCount: 2 });
    expect(onPushError).not.toHaveBeenCalled();

    bridge.dispose();
  });

  it('detects unavailable HTML fallback pages cleanly in fetchStatus', async () => {
    const mockFetch = vi.fn(async () => {
      return new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    });

    const bridge = new LogRelayBridge(getDefaultLogRelayConfig(), {}, mockFetch as typeof fetch);
    const res = await bridge.fetchStatus();
    expect(res.available).toBe(false);
    expect(res.status).toBeNull();
    bridge.dispose();
  });
});
