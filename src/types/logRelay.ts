export type LogRelayBindHost = '127.0.0.1' | '0.0.0.0';

export interface LogRelayConfig {
  /** 空字符串表示使用当前页面同源 Vite 内置转发服务；静态部署时可填如 http://127.0.0.1:5179 */
  apiBaseUrl: string;
  host: LogRelayBindHost;
  port: number;
  includeTimestamp: boolean;
  stripAnsi: boolean;
  includeParseFail: boolean;
  includeSystem: boolean;
  replayLines: number;
}

export interface LogRelayServerStatus {
  running: boolean;
  host: string;
  port: number;
  clientCount: number;
  tcpClientCount: number;
  httpClientCount: number;
  forwardedCount: number;
  droppedCount: number;
  recentCount: number;
  replayLines: number;
  startedAt: number | null;
  lastForwardAt: number | null;
  lastError: string | null;
}

export interface LogRelayUiState {
  checking: boolean;
  available: boolean;
  busy: boolean;
  status: LogRelayServerStatus;
  error: string | null;
}
