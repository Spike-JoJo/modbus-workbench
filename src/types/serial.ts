import type { AnsiSegment } from '../core/ansiParser';

export interface LogEntry {
  id: number;
  timestamp: number;
  source: 'device' | 'parse_fail' | 'system';
  text: string;
  rawBytes: Uint8Array;
  ansiSegments?: AnsiSegment[];
}

export interface ModbusPacketEntry {
  id: number;
  timestamp: number;
  direction: 'TX' | 'RX' | 'ERR';
  slave: number;
  func: number;
  summary: string;
  rawBytes: Uint8Array;
  durationMs?: number;
  isError?: boolean;
}

export interface PendingModbusRequest {
  id: number;
  slave: number;
  func: number;
  startAddress: number;
  quantity: number;
  txBytes: Uint8Array;
  sentAt: number;
  timeoutMs: number;
  summary: string;
}

export interface SerialConnectionState {
  connected: boolean;
  mode: 'webserial' | 'mock';
  portLabel: string;
  baudRate: number;
  dataBits: 7 | 8;
  stopBits: 1 | 2;
  parity: 'none' | 'even' | 'odd';
  timeoutMs: number;
  frameGapMs: number;
}

/* Web Serial API 最小类型补充，确保在标准 TypeScript DOM lib 下无报错 */
export interface SerialPortFilter {
  usbVendorId?: number;
  usbProductId?: number;
}

export interface SerialOptions {
  baudRate: number;
  dataBits?: 7 | 8;
  stopBits?: 1 | 2;
  parity?: 'none' | 'even' | 'odd';
  bufferSize?: number;
  flowControl?: 'none' | 'hardware';
}

export interface WebSerialPort {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: SerialOptions): Promise<void>;
  close(): Promise<void>;
  getInfo(): { usbVendorId?: number; usbProductId?: number };
}

export interface WebSerialNavigator {
  requestPort(options?: { filters?: SerialPortFilter[] }): Promise<WebSerialPort>;
  getPorts(): Promise<WebSerialPort[]>;
}

declare global {
  interface Navigator {
    serial?: WebSerialNavigator;
  }
}
