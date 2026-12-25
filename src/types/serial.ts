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
  mode: 'webserial' | 'webble' | 'mock';
  mockChannel?: 'serial' | 'ble';
  portLabel: string;
  baudRate: number;
  dataBits: 7 | 8;
  stopBits: 1 | 2;
  parity: 'none' | 'even' | 'odd';
  timeoutMs: number;
  frameGapMs: number;
}

export interface BleModbusOptions {
  serviceUuid?: number | string;
  writeCharUuid?: number | string;
  writeNoRespCharUuid?: number | string;
  notifyCharUuid?: number | string;
  chunkSize?: number;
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

/* Web Bluetooth API 最小类型补充，确保在标准 TypeScript DOM lib 下无报错 */
export type WebBluetoothServiceUUID = number | string;

export interface WebBluetoothLEScanFilter {
  services?: WebBluetoothServiceUUID[];
  name?: string;
  namePrefix?: string;
}

export interface WebBluetoothRequestDeviceOptions {
  filters?: WebBluetoothLEScanFilter[];
  optionalServices?: WebBluetoothServiceUUID[];
  acceptAllDevices?: boolean;
}

export interface WebBluetoothRemoteGATTCharacteristic extends EventTarget {
  readonly uuid: string;
  readonly value?: DataView | null;
  startNotifications(): Promise<WebBluetoothRemoteGATTCharacteristic>;
  stopNotifications(): Promise<WebBluetoothRemoteGATTCharacteristic>;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
  writeValue?(value: BufferSource): Promise<void>;
}

export interface WebBluetoothRemoteGATTService {
  readonly uuid: string;
  getCharacteristic(characteristic: WebBluetoothServiceUUID): Promise<WebBluetoothRemoteGATTCharacteristic>;
}

export interface WebBluetoothRemoteGATTServer {
  readonly connected: boolean;
  connect(): Promise<WebBluetoothRemoteGATTServer>;
  disconnect(): void;
  getPrimaryService(service: WebBluetoothServiceUUID): Promise<WebBluetoothRemoteGATTService>;
}

export interface WebBluetoothDevice extends EventTarget {
  readonly id: string;
  readonly name?: string;
  readonly gatt?: WebBluetoothRemoteGATTServer;
}

export interface WebBluetoothNavigator {
  requestDevice(options: WebBluetoothRequestDeviceOptions): Promise<WebBluetoothDevice>;
}

declare global {
  interface Navigator {
    serial?: WebSerialNavigator;
    bluetooth?: WebBluetoothNavigator;
  }
}
