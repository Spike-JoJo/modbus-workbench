export type YmodemBlockSize = 128 | 1024;

export type YmodemStage =
  | 'idle'
  | 'waiting_console'
  | 'waiting_handshake'
  | 'sending_header'
  | 'sending_data'
  | 'sending_eot'
  | 'sending_empty'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface YmodemOptions {
  /** 数据包载荷大小（1024 = YMODEM-1K，128 = YMODEM-128） */
  blockSize: YmodemBlockSize;
  /** 是否监听主板 SerialConsole 菜单并在检测到菜单时自动发送 '1' */
  autoEnterConsole: boolean;
  /** 等待接收端初始 'C' 握手的超时时间 (ms) */
  handshakeTimeoutMs: number;
  /** 第 0 包（文件头）发送后等待 ACK+C 的超时时间 (ms)，需覆盖外部 Flash 擦除耗时 */
  headerAckTimeoutMs: number;
  /** 单个数据包 / EOT 等待响应的超时时间 (ms) */
  packetTimeoutMs: number;
  /** 单包最大重传次数 */
  maxRetries: number;
}

export const DEFAULT_YMODEM_OPTIONS: YmodemOptions = {
  blockSize: 1024,
  autoEnterConsole: true,
  handshakeTimeoutMs: 120000,
  headerAckTimeoutMs: 30000,
  packetTimeoutMs: 10000,
  maxRetries: 10,
};

export interface YmodemProgress {
  stage: YmodemStage;
  fileName: string;
  fileSize: number;
  bytesSent: number;
  packetsSent: number;
  totalPackets: number;
  retries: number;
  speedBps: number;
  startedAt: number | null;
  elapsedMs: number;
  message: string;
  error?: string;
}

export interface YmodemEventEntry {
  id: number;
  timestamp: number;
  level: 'info' | 'tx' | 'rx' | 'success' | 'warn' | 'error';
  message: string;
}

export interface YmodemSelectedFile {
  originalName: string;
  size: number;
  data: Uint8Array;
  md5Hex: string;
  md5Prefix8: string;
}
