import type { ModbusFunctionCode } from '../types/protocol';
import type {
  BleModbusOptions,
  LogEntry,
  ModbusPacketEntry,
  PendingModbusRequest,
  SerialConnectionState,
  WebBluetoothDevice,
  WebBluetoothRemoteGATTCharacteristic,
  WebSerialPort,
} from '../types/serial';
import {
  appendCrc16,
  buildReadRequest,
  buildWriteMultipleRegistersRequest,
  buildWriteSingleRequest,
  parseModbusResponse,
  type ParsedModbusResponse,
} from './modbusRtu';
import { AnsiStreamParser, parseAnsiText } from './ansiParser';
import { MixedStreamSplitter } from './streamSplitter';
import { MockYmodemBoardReceiver } from './ymodemMockReceiver';
import { MockModbusAuthSlave, type MockChannelSource } from './mockModbusAuth';
import { MockCardWhitelistSlave } from './mockCardWhitelist';

export interface SerialManagerListeners {
  onStateChange: (state: SerialConnectionState) => void;
  onLog: (entry: LogEntry) => void;
  onPacket: (entry: ModbusPacketEntry) => void;
}

interface QueuedTransaction {
  req: PendingModbusRequest;
  resolve: (res: ParsedModbusResponse) => void;
  reject: (err: Error) => void;
}

export const BLE_MODBUS_DEFAULTS = {
  serviceUuid: '0000a002-0000-1000-8000-00805f9b34fb',
  writeCharUuid: '0000c302-0000-1000-8000-00805f9b34fb',
  writeNoRespCharUuid: '0000c303-0000-1000-8000-00805f9b34fb',
  notifyCharUuid: '0000c305-0000-1000-8000-00805f9b34fb',
  chunkSize: 20,
} as const;

export function toCanonicalBleUuid(uuid: number | string): string {
  if (typeof uuid === 'number') {
    return `${uuid.toString(16).padStart(8, '0')}-0000-1000-8000-00805f9b34fb`.toLowerCase();
  }
  const trimmed = uuid.trim().toLowerCase();
  if (/^(0x)?[0-9a-f]{4}$/.test(trimmed)) {
    const hex = trimmed.replace(/^0x/, '');
    return `0000${hex}-0000-1000-8000-00805f9b34fb`;
  }
  return trimmed;
}

function toShortBleUuid(canonical: string): string | null {
  const m = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.exec(canonical);
  return m ? m[1].toLowerCase() : null;
}

export function isBluefyOrIosWebBle(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const hasBt = typeof navigator.bluetooth !== 'undefined';
  const isIosUa =
    /iPhone|iPad|iPod/i.test(ua) ||
    (/Mac/i.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1);
  return /Bluefy/i.test(ua) || (isIosUa && hasBt);
}

function isUserCancelledBleError(err: unknown): boolean {
  if (!err) return false;
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  return name === 'NotFoundError' || /cancel/i.test(msg);
}

export function formatBleErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : '';
  if (raw.trim() === '2') {
    return '蓝牙请求失败（错误码 2）：请确认已在 iOS 设置中允许 Bluefy 使用蓝牙、已开启手机蓝牙，且页面通过 HTTPS 打开；如刚授权请重启 Bluefy 后重试。';
  }
  if (name === 'NotFoundError' || /cancel/i.test(raw)) {
    return '已取消选择蓝牙设备';
  }
  if (name === 'SecurityError') {
    return '浏览器阻止了蓝牙访问：请确认页面通过 HTTPS / localhost 打开，且由点击按钮触发。';
  }
  return raw || '蓝牙连接失败';
}

function extractBleNotifyBytes(value: unknown): Uint8Array | null {
  if (!value) return null;
  if (value instanceof DataView) {
    if (value.byteLength === 0) return null;
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (value instanceof Uint8Array) {
    return value.byteLength > 0 ? new Uint8Array(value) : null;
  }
  if (value instanceof ArrayBuffer) {
    return value.byteLength > 0 ? new Uint8Array(value.slice(0)) : null;
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    if (view.byteLength === 0) return null;
    return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
  }
  return null;
}

export class SerialModbusManager {
  private port: WebSerialPort | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private readLoopRunning = false;
  private bleDevice: WebBluetoothDevice | null = null;
  private bleWriteChar: WebBluetoothRemoteGATTCharacteristic | null = null;
  private bleWriteWithResponse = true;
  private bleNotifyChar: WebBluetoothRemoteGATTCharacteristic | null = null;
  private bleChunkSize: number = BLE_MODBUS_DEFAULTS.chunkSize;
  private bleNotifyHandler: ((ev: Event) => void) | null = null;
  private bleDisconnectHandler: (() => void) | null = null;
  private savedSerialTiming: { timeoutMs: number; frameGapMs: number } | null = null;
  private mockLogTimer: ReturnType<typeof setInterval> | null = null;
  private mockRegs = new Map<number, number>();
  private mockAccuMode = 0;
  private mockChannel: MockChannelSource = 'serial';
  private mockAuth = new MockModbusAuthSlave();
  private mockWhitelist = new MockCardWhitelistSlave({ seedDefaults: true });
  private mockYmodem: MockYmodemBoardReceiver | null = null;

  private rawRxHandler: ((chunk: Uint8Array) => void) | null = null;
  private rawDisconnectHandler: ((reason: string) => void) | null = null;

  private seqId = 1;
  private queue: QueuedTransaction[] = [];
  private activeTx: QueuedTransaction | null = null;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly splitter: MixedStreamSplitter;
  private readonly ansiParser = new AnsiStreamParser();
  private readonly listeners: SerialManagerListeners;

  private state: SerialConnectionState = {
    connected: false,
    mode: 'webserial',
    portLabel: '未连接',
    baudRate: 115200,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    timeoutMs: 600,
    frameGapMs: 30,
  };

  constructor(listeners: SerialManagerListeners) {
    this.listeners = listeners;
    this.splitter = new MixedStreamSplitter(
      {
        onModbusFrame: (frame, req) => this.handleMatchedModbusFrame(frame, req),
        onLogChunk: (bytes, source) => this.handleLogChunk(bytes, source),
      },
      this.state.frameGapMs
    );
    this.initMockMemory();
  }

  getState(): SerialConnectionState {
    return { ...this.state };
  }

  updateSerialParams(partial: Partial<SerialConnectionState>): void {
    this.state = { ...this.state, ...partial };
    if (partial.frameGapMs !== undefined) {
      this.splitter.setFrameGapMs(partial.frameGapMs);
    }
    this.emitState();
  }

  static isWebSerialSupported(): boolean {
    return typeof navigator !== 'undefined' && typeof navigator.serial !== 'undefined';
  }

  static isWebBluetoothSupported(): boolean {
    return typeof navigator !== 'undefined' && typeof navigator.bluetooth !== 'undefined';
  }

  async connectWebBluetooth(options?: BleModbusOptions): Promise<void> {
    if (!SerialModbusManager.isWebBluetoothSupported()) {
      throw new Error(
        '当前浏览器不支持 Web Bluetooth API，请使用桌面端 Chrome / Edge、Android Chrome，或 iOS Bluefy 并通过 localhost / HTTPS 访问。'
      );
    }

    const serviceUuid = toCanonicalBleUuid(options?.serviceUuid ?? BLE_MODBUS_DEFAULTS.serviceUuid);
    const writeCharUuid = toCanonicalBleUuid(options?.writeCharUuid ?? BLE_MODBUS_DEFAULTS.writeCharUuid);
    const writeNoRespCharUuid = toCanonicalBleUuid(
      options?.writeNoRespCharUuid ?? BLE_MODBUS_DEFAULTS.writeNoRespCharUuid
    );
    const notifyCharUuid = toCanonicalBleUuid(options?.notifyCharUuid ?? BLE_MODBUS_DEFAULTS.notifyCharUuid);
    const chunkSize = Math.max(1, Math.min(244, options?.chunkSize ?? BLE_MODBUS_DEFAULTS.chunkSize));

    const bt = navigator.bluetooth!;
    const bluefy = isBluefyOrIosWebBle();

    // 切勿在 requestDevice 前无条件 await disconnect()，否则 iOS Bluefy 可能丢失用户点击手势上下文。
    let device: WebBluetoothDevice;
    try {
      if (bluefy) {
        try {
          device = await bt.requestDevice({
            acceptAllDevices: true,
            optionalServices: [serviceUuid],
          });
        } catch (firstErr) {
          if (isUserCancelledBleError(firstErr)) throw firstErr;
          try {
            device = await bt.requestDevice({
              filters: [{ services: [serviceUuid] }],
              optionalServices: [serviceUuid],
            });
          } catch (secondErr) {
            if (isUserCancelledBleError(secondErr)) throw secondErr;
            device = await bt.requestDevice({
              acceptAllDevices: true,
            });
          }
        }
      } else {
        try {
          device = await bt.requestDevice({
            filters: [{ services: [serviceUuid] }, { namePrefix: 'AEV' }],
            optionalServices: [serviceUuid],
          });
        } catch (firstErr) {
          if (isUserCancelledBleError(firstErr)) throw firstErr;
          device = await bt.requestDevice({
            acceptAllDevices: true,
            optionalServices: [serviceUuid],
          });
        }
      }
    } catch (err) {
      throw new Error(formatBleErrorMessage(err));
    }

    if (this.state.connected || this.port || this.bleDevice) {
      await this.disconnect();
    }

    if (!device.gatt) {
      throw new Error('所选蓝牙设备不支持 GATT 服务');
    }

    const getPrimaryServiceCompat = async (
      server: NonNullable<WebBluetoothDevice['gatt']>,
      canonical: string
    ) => {
      try {
        return await server.getPrimaryService(canonical);
      } catch {
        const shortHex = toShortBleUuid(canonical);
        if (shortHex) {
          try {
            return await server.getPrimaryService(parseInt(shortHex, 16));
          } catch {
            return await server.getPrimaryService(shortHex);
          }
        }
        throw new Error(`未在设备中找到蓝牙服务 ${canonical}`);
      }
    };

    const getCharacteristicCompat = async (
      service: Awaited<ReturnType<NonNullable<WebBluetoothDevice['gatt']>['getPrimaryService']>>,
      canonical: string
    ) => {
      try {
        return await service.getCharacteristic(canonical);
      } catch {
        const shortHex = toShortBleUuid(canonical);
        if (shortHex) {
          try {
            return await service.getCharacteristic(parseInt(shortHex, 16));
          } catch {
            return await service.getCharacteristic(shortHex);
          }
        }
        throw new Error(`未在服务中找到蓝牙特征 ${canonical}`);
      }
    };

    let server: Awaited<ReturnType<NonNullable<WebBluetoothDevice['gatt']>['connect']>>;
    try {
      server = await device.gatt.connect();
    } catch (err) {
      throw new Error(`蓝牙 GATT 连接失败: ${formatBleErrorMessage(err)}`);
    }

    let writeChar: WebBluetoothRemoteGATTCharacteristic | null = null;
    let writeWithResponse = true;
    let notifyChar: WebBluetoothRemoteGATTCharacteristic | null = null;

    try {
      const service = await getPrimaryServiceCompat(server, serviceUuid);
      try {
        writeChar = await getCharacteristicCompat(service, writeCharUuid);
        writeWithResponse = true;
      } catch {
        writeChar = await getCharacteristicCompat(service, writeNoRespCharUuid);
        writeWithResponse = false;
      }
      notifyChar = await getCharacteristicCompat(service, notifyCharUuid);

      const onNotify = (ev: Event) => {
        const target = ev.target as WebBluetoothRemoteGATTCharacteristic | null;
        const chunk = extractBleNotifyBytes(target?.value);
        if (!chunk) return;
        if (this.rawRxHandler) {
          this.rawRxHandler(chunk);
        } else {
          this.splitter.push(chunk);
        }
      };

      const onDisconnected = () => {
        if (this.bleDevice !== device) return;
        this.emitSystemLog('检测到蓝牙设备断开连接');
        void this.disconnect();
      };

      notifyChar.addEventListener('characteristicvaluechanged', onNotify);
      await notifyChar.startNotifications();
      device.addEventListener('gattserverdisconnected', onDisconnected);

      this.bleDevice = device;
      this.bleWriteChar = writeChar;
      this.bleWriteWithResponse = writeWithResponse;
      this.bleNotifyChar = notifyChar;
      this.bleChunkSize = chunkSize;
      this.bleNotifyHandler = onNotify;
      this.bleDisconnectHandler = onDisconnected;
      this.savedSerialTiming = {
        timeoutMs: this.state.timeoutMs,
        frameGapMs: this.state.frameGapMs,
      };

      const bleTimeoutMs = Math.max(this.state.timeoutMs, 1500);
      const bleFrameGapMs = Math.max(this.state.frameGapMs, 80);
      this.splitter.setFrameGapMs(bleFrameGapMs);

      const devName = device.name?.trim() || 'ESP-AT';
      const shortSvc = toShortBleUuid(serviceUuid);
      this.state = {
        ...this.state,
        connected: true,
        mode: 'webble',
        portLabel: `BLE ${devName}`,
        timeoutMs: bleTimeoutMs,
        frameGapMs: bleFrameGapMs,
      };
      this.emitState();
      this.emitSystemLog(
        `已连接蓝牙 (${devName}, Service ${shortSvc ? `0x${shortSvc.toUpperCase()}` : serviceUuid}, 分片 ${chunkSize}B, 超时 ${bleTimeoutMs}ms)`
      );
    } catch (err) {
      if (device.gatt.connected) {
        device.gatt.disconnect();
      }
      throw new Error(formatBleErrorMessage(err));
    }
  }

  async connectWebSerial(): Promise<void> {
    if (!SerialModbusManager.isWebSerialSupported()) {
      throw new Error('当前浏览器不支持 Web Serial API，请使用 Chrome / Edge 桌面端打开，或开启“模拟设备”体验。');
    }
    await this.disconnect();

    const port = await navigator.serial!.requestPort();
    await port.open({
      baudRate: this.state.baudRate,
      dataBits: this.state.dataBits,
      stopBits: this.state.stopBits,
      parity: this.state.parity,
    });

    this.port = port;
    this.writer = port.writable ? port.writable.getWriter() : null;
    const info = port.getInfo();
    const vidPid =
      info.usbVendorId !== undefined
        ? `USB ${info.usbVendorId.toString(16).padStart(4, '0')}:${(info.usbProductId ?? 0)
            .toString(16)
            .padStart(4, '0')}`
        : 'WebSerial 串口';

    this.state = {
      ...this.state,
      connected: true,
      mode: 'webserial',
      portLabel: vidPid,
    };
    this.emitState();
    this.emitSystemLog(`已连接串口 (${vidPid}, ${this.state.baudRate} ${this.state.dataBits}${this.state.parity[0].toUpperCase()}${this.state.stopBits})`);
    void this.startReadLoop();
  }

  async connectMock(channel: MockChannelSource = 'serial'): Promise<void> {
    await this.disconnect();
    this.mockChannel = channel;
    this.state = {
      ...this.state,
      connected: true,
      mode: 'mock',
      mockChannel: channel,
      portLabel: channel === 'ble' ? 'Mock 虚拟蓝牙桩 (BLE)' : 'Mock 虚拟充电桩 (混合日志)',
    };
    this.emitState();
    this.emitSystemLog(
      channel === 'ble'
        ? '已连接 Mock 虚拟蓝牙桩（仅开放无感蓝牙与认证区，用于验证 BLE 鉴权流程）'
        : '已连接 Mock 虚拟充电桩（会周期性混入带 ANSI 颜色的设备日志，用于验证帧分离）'
    );

    if (channel === 'ble') {
      return;
    }

    const encoder = new TextEncoder();
    this.mockYmodem = new MockYmodemBoardReceiver((bytes) => {
      if (!this.state.connected || this.state.mode !== 'mock') return;
      if (this.rawRxHandler) {
        this.rawRxHandler(bytes);
      } else {
        this.splitter.push(bytes);
      }
    });

    let tick = 0;
    this.mockLogTimer = setInterval(() => {
      if (!this.state.connected || this.state.mode !== 'mock') return;
      if (this.rawRxHandler || (this.mockYmodem && this.mockYmodem.getState() !== 'idle')) return;
      tick++;
      const sampleLogs = [
        `\x1b[32m[I/chg]\x1b[0m CP=11.98V state=IDLE accu_mode=${this.mockAccuMode} tick=${tick}\r\n`,
        `\x1b[36m[D/meter]\x1b[0m U=220.4V I=0.00A P=0.0W E=12.34kWh\r\n`,
        `\x1b[33m[W/dtu]\x1b[0m RSSI=24 net=ONLINE server=192.168.1.100:8080\r\n`,
      ];
      const msg = sampleLogs[tick % sampleLogs.length];
      this.splitter.push(encoder.encode(msg));
    }, 2600);
  }

  async disconnect(): Promise<void> {
    this.readLoopRunning = false;
    if (this.mockLogTimer !== null) {
      clearInterval(this.mockLogTimer);
      this.mockLogTimer = null;
    }

    if (this.mockYmodem) {
      this.mockYmodem.reset();
      this.mockYmodem = null;
    }

    if (this.state.mode === 'mock' && this.mockChannel === 'ble') {
      this.mockAuth.onBleDisconnect(0);
    }

    if (this.rawDisconnectHandler) {
      const cb = this.rawDisconnectHandler;
      this.rawRxHandler = null;
      this.rawDisconnectHandler = null;
      cb('串口已断开');
    } else {
      this.rawRxHandler = null;
    }

    this.rejectAllPending('串口已断开');
    this.splitter.reset();
    this.ansiParser.reset();

    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch {
        // ignore
      }
      try {
        this.reader.releaseLock();
      } catch {
        // ignore
      }
      this.reader = null;
    }

    if (this.writer) {
      try {
        this.writer.releaseLock();
      } catch {
        // ignore
      }
      this.writer = null;
    }

    if (this.port) {
      try {
        await this.port.close();
      } catch {
        // ignore
      }
      this.port = null;
    }

    if (this.bleNotifyChar) {
      if (this.bleNotifyHandler) {
        this.bleNotifyChar.removeEventListener('characteristicvaluechanged', this.bleNotifyHandler);
      }
      try {
        if (this.bleDevice?.gatt?.connected) {
          await this.bleNotifyChar.stopNotifications();
        }
      } catch {
        // ignore
      }
      this.bleNotifyChar = null;
      this.bleNotifyHandler = null;
    }

    if (this.bleDevice) {
      const dev = this.bleDevice;
      this.bleDevice = null;
      if (this.bleDisconnectHandler) {
        dev.removeEventListener('gattserverdisconnected', this.bleDisconnectHandler);
        this.bleDisconnectHandler = null;
      }
      try {
        if (dev.gatt?.connected) {
          dev.gatt.disconnect();
        }
      } catch {
        // ignore
      }
    }
    this.bleWriteChar = null;

    const restoredTiming = this.savedSerialTiming;
    this.savedSerialTiming = null;
    if (restoredTiming) {
      this.splitter.setFrameGapMs(restoredTiming.frameGapMs);
    }

    if (this.state.connected) {
      const wasBle =
        this.state.mode === 'webble' ||
        (this.state.mode === 'mock' && this.state.mockChannel === 'ble');
      this.state = {
        ...this.state,
        connected: false,
        portLabel: '未连接',
        timeoutMs: restoredTiming?.timeoutMs ?? this.state.timeoutMs,
        frameGapMs: restoredTiming?.frameGapMs ?? this.state.frameGapMs,
      };
      this.emitState();
      this.emitSystemLog(wasBle ? '蓝牙已断开' : '串口已断开');
    }
  }

  async readRegisters(
    slave: number,
    func: ModbusFunctionCode,
    startAddress: number,
    quantity: number,
    summary?: string
  ): Promise<ParsedModbusResponse> {
    const txBytes = buildReadRequest(slave, func, startAddress, quantity);
    return this.enqueueRequest({
      id: this.seqId++,
      slave,
      func,
      startAddress,
      quantity,
      txBytes,
      sentAt: 0,
      timeoutMs: this.state.timeoutMs,
      summary:
        summary ??
        `读 FC0${func} @ 0x${startAddress.toString(16).padStart(4, '0').toUpperCase()} × ${quantity}`,
    });
  }

  async writeSingle(
    slave: number,
    func: ModbusFunctionCode,
    address: number,
    value: number,
    summary?: string
  ): Promise<ParsedModbusResponse> {
    const txBytes = buildWriteSingleRequest(slave, func, address, value);
    return this.enqueueRequest({
      id: this.seqId++,
      slave,
      func,
      startAddress: address,
      quantity: 1,
      txBytes,
      sentAt: 0,
      timeoutMs: this.state.timeoutMs,
      summary:
        summary ??
        `写 FC0${func} @ 0x${address.toString(16).padStart(4, '0').toUpperCase()} = 0x${value
          .toString(16)
          .padStart(4, '0')
          .toUpperCase()}`,
    });
  }

  async writeMultiple(
    slave: number,
    startAddress: number,
    regs: number[],
    summary?: string
  ): Promise<ParsedModbusResponse> {
    const txBytes = buildWriteMultipleRegistersRequest(slave, startAddress, regs);
    return this.enqueueRequest({
      id: this.seqId++,
      slave,
      func: 16,
      startAddress,
      quantity: regs.length,
      txBytes,
      sentAt: 0,
      timeoutMs: this.state.timeoutMs,
      summary:
        summary ??
        `写 FC10 @ 0x${startAddress.toString(16).padStart(4, '0').toUpperCase()} × ${regs.length}`,
    });
  }

  async sendRawText(text: string): Promise<void> {
    if (!this.state.connected) throw new Error('设备未连接');
    const bytes = new TextEncoder().encode(text);
    if (this.state.mode === 'mock') {
      if (this.mockYmodem && this.mockYmodem.getState() !== 'idle') {
        this.mockYmodem.feedFromHost(bytes);
        return;
      }
      this.splitter.push(new TextEncoder().encode(`\x1b[35m[MOCK-ECHO]\x1b[0m ${text}`));
      return;
    }
    if (this.state.mode === 'webble') {
      await this.writeBleChunked(bytes);
      return;
    }
    if (!this.writer) throw new Error('串口不可写');
    await this.writer.write(bytes);
  }

  /** 发送原始二进制字节（供 YMODEM 等二进制协议使用） */
  async sendRawBytes(bytes: Uint8Array): Promise<void> {
    if (!this.state.connected) throw new Error('设备未连接');
    if (this.state.mode === 'mock') {
      this.mockYmodem?.feedFromHost(bytes);
      return;
    }
    if (this.state.mode === 'webble') {
      await this.writeBleChunked(bytes);
      return;
    }
    if (!this.writer) throw new Error('串口写通道不可用');
    await this.writer.write(bytes);
  }

  isRawSessionActive(): boolean {
    return this.rawRxHandler !== null;
  }

  /**
   * 独占串口原始收发通道（用于 YMODEM 传输）。
   * 独占期间会暂停 Modbus 队列并绕过 MixedStreamSplitter，防止协议帧被分流或干扰。
   */
  acquireRawSession(
    onRx: (chunk: Uint8Array) => void,
    onDisconnect?: (reason: string) => void
  ): () => void {
    if (!this.state.connected) {
      throw new Error('串口未连接');
    }
    if (this.rawRxHandler !== null) {
      throw new Error('串口已被其他文件传输会话占用');
    }

    this.rejectAllPending('已切换至 YMODEM 文件下发，Modbus 请求已暂停');
    this.splitter.reset();
    this.rawRxHandler = onRx;
    this.rawDisconnectHandler = onDisconnect ?? null;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.rawRxHandler === onRx) {
        this.rawRxHandler = null;
      }
      if (this.rawDisconnectHandler === (onDisconnect ?? null)) {
        this.rawDisconnectHandler = null;
      }
    };
  }

  /** 在 YMODEM 控制台/握手阶段将主板打印的文本透传回日志流 */
  pushConsoleBytesToLog(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.splitter.push(bytes);
  }

  /** Mock 模式下模拟主板上电打印 SerialConsole 升级菜单 */
  triggerMockBootMenu(): void {
    if (!this.state.connected || this.state.mode !== 'mock') {
      throw new Error('仅在「模拟设备」连接状态下支持模拟主板升级菜单');
    }
    this.mockYmodem?.startBootMenu();
  }

  private enqueueRequest(req: PendingModbusRequest): Promise<ParsedModbusResponse> {
    if (!this.state.connected) {
      return Promise.reject(new Error('串口未连接'));
    }
    if (this.rawRxHandler !== null) {
      return Promise.reject(new Error('当前正在进行 YMODEM 文件下发，已暂停 Modbus 通信'));
    }
    return new Promise<ParsedModbusResponse>((resolve, reject) => {
      this.queue.push({ req, resolve, reject });
      void this.pumpQueue();
    });
  }

  private async pumpQueue(): Promise<void> {
    if (this.activeTx || this.queue.length === 0) return;

    const next = this.queue.shift()!;
    this.activeTx = next;
    next.req.sentAt = Date.now();

    this.listeners.onPacket({
      id: this.seqId++,
      timestamp: next.req.sentAt,
      direction: 'TX',
      slave: next.req.slave,
      func: next.req.func,
      summary: next.req.summary,
      rawBytes: next.req.txBytes,
    });

    // 广播地址 0x00 无响应
    if (next.req.slave === 0) {
      try {
        await this.writeBytes(next.req.txBytes);
        this.activeTx = null;
        next.resolve({
          ok: true,
          slave: 0,
          func: next.req.func,
          isException: false,
          raw: new Uint8Array(0),
        });
      } catch (e) {
        this.activeTx = null;
        next.reject(e instanceof Error ? e : new Error(String(e)));
      }
      void this.pumpQueue();
      return;
    }

    this.splitter.setPendingRequest(next.req);
    this.activeTimer = setTimeout(() => {
      if (this.activeTx !== next) return;
      this.activeTimer = null;
      this.activeTx = null;
      this.splitter.flushPendingTimeout();
      this.listeners.onPacket({
        id: this.seqId++,
        timestamp: Date.now(),
        direction: 'ERR',
        slave: next.req.slave,
        func: next.req.func,
        summary: `响应超时 (${next.req.timeoutMs}ms): ${next.req.summary}`,
        rawBytes: new Uint8Array(0),
        durationMs: Date.now() - next.req.sentAt,
        isError: true,
      });
      next.reject(new Error(`Modbus 响应超时 (${next.req.timeoutMs}ms)`));
      void this.pumpQueue();
    }, next.req.timeoutMs);

    try {
      await this.writeBytes(next.req.txBytes);
    } catch (e) {
      if (this.activeTimer) clearTimeout(this.activeTimer);
      this.activeTimer = null;
      this.activeTx = null;
      this.splitter.setPendingRequest(null);
      next.reject(e instanceof Error ? e : new Error(String(e)));
      void this.pumpQueue();
    }
  }

  private async writeBleChunked(bytes: Uint8Array): Promise<void> {
    const ch = this.bleWriteChar;
    if (!ch) throw new Error('蓝牙写通道不可用');
    for (let offset = 0; offset < bytes.length; offset += this.bleChunkSize) {
      const slice = bytes.slice(offset, Math.min(offset + this.bleChunkSize, bytes.length));
      if (this.bleWriteWithResponse && typeof ch.writeValueWithResponse === 'function') {
        await ch.writeValueWithResponse(slice);
      } else if (!this.bleWriteWithResponse && typeof ch.writeValueWithoutResponse === 'function') {
        await ch.writeValueWithoutResponse(slice);
      } else if (typeof ch.writeValueWithResponse === 'function') {
        await ch.writeValueWithResponse(slice);
      } else if (typeof ch.writeValueWithoutResponse === 'function') {
        await ch.writeValueWithoutResponse(slice);
      } else if (typeof ch.writeValue === 'function') {
        await ch.writeValue(slice);
      } else {
        throw new Error('蓝牙特征不支持写入操作');
      }
    }
  }

  private async writeBytes(bytes: Uint8Array): Promise<void> {
    if (this.state.mode === 'mock') {
      this.handleMockTx(bytes);
      return;
    }
    if (this.state.mode === 'webble') {
      await this.writeBleChunked(bytes);
      return;
    }
    if (!this.writer) throw new Error('串口写通道不可用');
    await this.writer.write(bytes);
  }

  private async startReadLoop(): Promise<void> {
    if (!this.port?.readable) return;
    this.readLoopRunning = true;
    this.reader = this.port.readable.getReader();

    try {
      while (this.readLoopRunning) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value && value.length > 0) {
          if (this.rawRxHandler) {
            this.rawRxHandler(value);
          } else {
            this.splitter.push(value);
          }
        }
      }
    } catch (err) {
      if (this.readLoopRunning) {
        this.emitSystemLog(`串口读取异常: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (this.readLoopRunning) {
        await this.disconnect();
      }
    }
  }

  private handleMatchedModbusFrame(frame: Uint8Array, req: PendingModbusRequest): void {
    if (!this.activeTx || this.activeTx.req.id !== req.id) return;
    const tx = this.activeTx;
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    this.activeTx = null;

    const parsed = parseModbusResponse(frame);
    const durationMs = Date.now() - req.sentAt;

    this.listeners.onPacket({
      id: this.seqId++,
      timestamp: Date.now(),
      direction: parsed.ok ? 'RX' : 'ERR',
      slave: parsed.slave,
      func: parsed.func,
      summary: parsed.ok
        ? `成功 (${req.summary})`
        : parsed.exceptionMessage ?? '解析失败',
      rawBytes: frame,
      durationMs,
      isError: !parsed.ok,
    });

    if (parsed.ok) {
      tx.resolve(parsed);
    } else {
      tx.reject(new Error(parsed.exceptionMessage ?? 'Modbus 异常响应'));
    }

    void this.pumpQueue();
  }

  private handleLogChunk(bytes: Uint8Array, source: 'device' | 'parse_fail'): void {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const lineText = text.replace(/\r?\n$/, '');
    const ansiSegments = source === 'device' ? this.ansiParser.parse(lineText) : parseAnsiText(lineText);
    this.listeners.onLog({
      id: this.seqId++,
      timestamp: Date.now(),
      source,
      text,
      rawBytes: bytes,
      ansiSegments,
    });
  }

  private emitSystemLog(text: string): void {
    const bytes = new TextEncoder().encode(text);
    this.listeners.onLog({
      id: this.seqId++,
      timestamp: Date.now(),
      source: 'system',
      text,
      rawBytes: bytes,
    });
  }

  private emitState(): void {
    this.listeners.onStateChange(this.getState());
  }

  private rejectAllPending(reason: string): void {
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    if (this.activeTx) {
      this.activeTx.reject(new Error(reason));
      this.activeTx = null;
    }
    while (this.queue.length > 0) {
      this.queue.shift()!.reject(new Error(reason));
    }
  }

  /* ========== Mock 虚拟充电桩内存与响应仿真 ========== */
  private initMockMemory(): void {
    const putU32 = (addr: number, val: number) => {
      this.mockRegs.set(addr, (val >>> 16) & 0xffff);
      this.mockRegs.set(addr + 1, val & 0xffff);
    };
    const putFloat = (addr: number, val: number) => {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, val, false);
      const u = new DataView(buf).getUint32(0, false);
      putU32(addr, u);
    };
    const putStr = (addr: number, len: number, str: string) => {
      const bytes = new TextEncoder().encode(str);
      for (let i = 0; i < len; i++) {
        const hi = bytes[i * 2] ?? 0;
        const lo = bytes[i * 2 + 1] ?? 0;
        this.mockRegs.set(addr + i, (hi << 8) | lo);
      }
    };

    // 基础参数 (常规)
    this.mockRegs.set(0, 6);
    this.mockRegs.set(3, 115200 & 0xffff);
    putU32(6, 123456);
    putU32(8, 888888);
    putStr(10, 16, 'AEVAC-F425-0001');
    putU32(26, 2);

    // 额定参数 & 服务器
    putU32(28, 7000);
    putU32(30, 32);
    putU32(32, 1);
    this.mockRegs.set(40, (192 << 8) | 168);
    this.mockRegs.set(41, (1 << 8) | 100);
    this.mockRegs.set(42, 8080);

    // 网络与计量
    this.mockRegs.set(55, 25);
    this.mockRegs.set(56, 2);
    this.mockRegs.set(57, 2);
    putFloat(65, 220.5);
    putFloat(67, 15.82);
    putFloat(69, 50.0);
    putFloat(71, 3488.3);
    this.mockRegs.set(79, 1256); // 12.56 kWh

    // 诊断与版本
    this.mockRegs.set(92, 2103); // v2.1.0.3
    this.mockRegs.set(97, 0x0000); // 无故障
    putFloat(98, 12.01);
    putFloat(100, 220.4);

    // 控制与时间
    this.mockRegs.set(104, 1001);
    this.mockRegs.set(105, 0);
    this.mockRegs.set(107, 0); // accu_mode = 0
    this.mockRegs.set(177, (26 << 8) | 12);
    this.mockRegs.set(178, (3 << 8) | 15);
    this.mockRegs.set(179, (45 << 8) | 20);
    this.mockRegs.set(180, 533); // 53.3%
    this.mockRegs.set(181, 42);
    this.mockRegs.set(182, 0);
    this.mockRegs.set(183, 9999);

    // 域名（前 64B: 0x00BC-0x00DB，后 64B: 0x01E2-0x0201）与以太网
    const putSplitStr128 = (frontAddr: number, rearAddr: number, text: string) => {
      const bytes = new TextEncoder().encode(text);
      for (let i = 0; i < 32; i++) {
        const hi = bytes[i * 2] ?? 0;
        const lo = bytes[i * 2 + 1] ?? 0;
        this.mockRegs.set(frontAddr + i, (hi << 8) | lo);
      }
      for (let i = 0; i < 32; i++) {
        const hi = bytes[64 + i * 2] ?? 0;
        const lo = bytes[64 + i * 2 + 1] ?? 0;
        this.mockRegs.set(rearAddr + i, (hi << 8) | lo);
      }
    };

    this.mockRegs.set(187, 1);
    putSplitStr128(
      188,
      482,
      'mqtt>mqtt.long-domain-demo.example.com:20070/http>http.long-domain-demo.example.com:40001'
    );
    this.mockRegs.set(256, (192 << 8) | 168);
    this.mockRegs.set(257, (1 << 8) | 88);
    this.mockRegs.set(258, (192 << 8) | 168);
    this.mockRegs.set(259, (1 << 8) | 1);
    this.mockRegs.set(260, (255 << 8) | 255);
    this.mockRegs.set(261, (255 << 8) | 0);
    this.mockRegs.set(262, 0x0211);
    this.mockRegs.set(263, 0x2233);
    this.mockRegs.set(264, 0x4455);
    this.mockRegs.set(265, 1);

    // 二维码（前 64B: 0x010A-0x0129，后 64B: 0x0202-0x0221）
    putSplitStr128(
      266,
      514,
      'https://charge.example.com/qrcode/v2/station-001/charger-202612030001/gun-1?mode=standard'
    );

    // RN8209C 校表区 (0x0300-0x031F)
    this.mockRegs.set(0x0300, 0); // IDLE
    this.mockRegs.set(0x0301, 0); // ERR_NONE
    this.mockRegs.set(0x0303, 2200);
    this.mockRegs.set(0x0304, 1000);
    this.mockRegs.set(0x0305, 50000);
    this.mockRegs.set(0x0306, 16510);
    this.mockRegs.set(0x0307, 1000);
    this.mockRegs.set(0x030a, 2204);
    this.mockRegs.set(0x030b, 1001);
    putU32(0x030c, 2206);
    this.mockRegs.set(0x030e, 120);
    this.mockRegs.set(0x031a, 1);
    this.mockRegs.set(0x031b, 1);
    putFloat(0x031c, 0.0001245);
    putFloat(0x031e, 0.0000432);

    // 无感蓝牙充电区 (0x0320-0x0325)
    this.mockRegs.set(0x0320, 0); // 出厂默认关闭
    this.mockRegs.set(0x0321, 0); // 配对窗口关闭
    this.mockRegs.set(0x0322, 0); // 清空触发
    this.mockRegs.set(0x0323, 1); // 模拟当前已绑定 1 台
    this.mockRegs.set(0x0324, 3); // 默认绑定上限 3 台
    this.mockRegs.set(0x0325, 1); // 待机广播中
  }

  private handleMockTx(txBytes: Uint8Array): void {
    const slave = txBytes[0];
    const func = txBytes[1];
    const addr = (txBytes[2] << 8) | txBytes[3];

    setTimeout(() => {
      if (!this.state.connected || this.state.mode !== 'mock') return;

      let resp: Uint8Array;
      const qtyForCheck =
        func === 0x03 || func === 0x04 || func === 0x10 ? (txBytes[4] << 8) | txBytes[5] : 1;
      const deniedCode = this.mockAuth.checkAccess(this.mockChannel, 0, func, addr, qtyForCheck);
      if (deniedCode !== undefined) {
        resp = appendCrc16(new Uint8Array([slave, func | 0x80, deniedCode]));
        this.splitter.push(resp);
        return;
      }

      if (func === 0x03 || func === 0x04) {
        const qty = (txBytes[4] << 8) | txBytes[5];
        const authRead = this.mockAuth.handleRead(this.mockChannel, 0, addr, qty);
        if (authRead.handled) {
          if (authRead.exceptionCode !== undefined) {
            resp = appendCrc16(new Uint8Array([slave, func | 0x80, authRead.exceptionCode]));
          } else {
            const regsOut = authRead.regs ?? [];
            const payload = new Uint8Array(3 + regsOut.length * 2);
            payload[0] = slave;
            payload[1] = func;
            payload[2] = regsOut.length * 2;
            for (let i = 0; i < regsOut.length; i++) {
              payload[3 + i * 2] = (regsOut[i] >>> 8) & 0xff;
              payload[3 + i * 2 + 1] = regsOut[i] & 0xff;
            }
            resp = appendCrc16(payload);
          }
          this.splitter.push(resp);
          return;
        }
        const wlRead = this.mockWhitelist.handleRead(addr, qty);
        if (wlRead.handled) {
          if (wlRead.exceptionCode !== undefined) {
            resp = appendCrc16(new Uint8Array([slave, func | 0x80, wlRead.exceptionCode]));
          } else {
            const regsOut = wlRead.regs ?? [];
            const payload = new Uint8Array(3 + regsOut.length * 2);
            payload[0] = slave;
            payload[1] = func;
            payload[2] = regsOut.length * 2;
            for (let i = 0; i < regsOut.length; i++) {
              payload[3 + i * 2] = (regsOut[i] >>> 8) & 0xff;
              payload[3 + i * 2 + 1] = regsOut[i] & 0xff;
            }
            resp = appendCrc16(payload);
          }
          this.splitter.push(resp);
          return;
        }
        const payload = new Uint8Array(3 + qty * 2);
        payload[0] = slave;
        payload[1] = func;
        payload[2] = qty * 2;
        for (let i = 0; i < qty; i++) {
          let val = this.mockRegs.get(addr + i) ?? 0;
          if (addr + i === 460) val = this.mockWhitelist.getCardEnable() ? 1 : 0;
          // 模拟 ACCU 模式下 0x0000–0x0017 映射变化
          if (this.mockAccuMode === 1 && addr + i === 0) val = 1;
          if (this.mockAccuMode === 1 && addr + i === 13) val = 70;
          if (this.mockAccuMode === 1 && addr + i === 14) val = 2;
          if (this.mockAccuMode === 1 && addr + i === 15) val = 2205;
          if (this.mockAccuMode === 1 && addr + i === 23) val = slave;
          payload[3 + i * 2] = (val >>> 8) & 0xff;
          payload[3 + i * 2 + 1] = val & 0xff;
        }
        resp = appendCrc16(payload);
      } else if (func === 0x06) {
        const val = (txBytes[4] << 8) | txBytes[5];
        const authWrite = this.mockAuth.handleWrite(this.mockChannel, 0, addr, [val]);
        if (authWrite.handled) {
          resp =
            authWrite.exceptionCode !== undefined
              ? appendCrc16(new Uint8Array([slave, func | 0x80, authWrite.exceptionCode]))
              : appendCrc16(txBytes.slice(0, 6));
          this.splitter.push(resp);
          return;
        }
        const wlWrite = this.mockWhitelist.handleWrite(addr, [val]);
        if (wlWrite.handled) {
          resp =
            wlWrite.exceptionCode !== undefined
              ? appendCrc16(new Uint8Array([slave, func | 0x80, wlWrite.exceptionCode]))
              : appendCrc16(txBytes.slice(0, 6));
          this.splitter.push(resp);
          return;
        }
        if (addr === 103 && val === 0xff00) {
          this.mockAuth.onFactoryReset();
          this.mockWhitelist.onFactoryReset();
        } else if (addr === 460) {
          this.mockWhitelist.setCardEnable(val !== 0);
          this.mockRegs.set(460, val !== 0 ? 1 : 0);
        } else if (addr === 107) {
          this.mockAccuMode = val === 1 ? 1 : 0;
          this.mockRegs.set(107, this.mockAccuMode);
        } else if (addr === 0x0302) {
          if (this.mockAccuMode !== 0) {
            resp = appendCrc16(new Uint8Array([slave, func | 0x80, 0x03]));
            this.splitter.push(resp);
            return;
          }
          this.mockRegs.set(0x0300, 3); // DONE
          this.mockRegs.set(0x0301, 0);
        } else if (addr === 0x0320) {
          if (val > 1) {
            resp = appendCrc16(new Uint8Array([slave, func | 0x80, 0x03]));
            this.splitter.push(resp);
            return;
          }
          this.mockRegs.set(0x0320, val);
        } else if (addr === 0x0321) {
          const bondCnt = this.mockRegs.get(0x0323) ?? 0;
          const maxBonds = this.mockRegs.get(0x0324) ?? 3;
          if (val > 300 || (val > 0 && bondCnt >= maxBonds)) {
            resp = appendCrc16(new Uint8Array([slave, func | 0x80, 0x03]));
            this.splitter.push(resp);
            return;
          }
          this.mockRegs.set(0x0321, val);
          this.mockRegs.set(0x0325, val > 0 ? 2 : 1);
        } else if (addr === 0x0322) {
          if (val !== 0 && val !== 0xff00) {
            resp = appendCrc16(new Uint8Array([slave, func | 0x80, 0x03]));
            this.splitter.push(resp);
            return;
          }
          if (val === 0xff00) {
            this.mockRegs.set(0x0323, 0);
            this.mockRegs.set(0x0321, 0);
            this.mockRegs.set(0x0325, 1);
          }
        } else {
          this.mockRegs.set(addr, val);
        }
        resp = appendCrc16(txBytes.slice(0, 6));
      } else if (func === 0x10) {
        const qty = (txBytes[4] << 8) | txBytes[5];
        const writeRegs: number[] = [];
        for (let i = 0; i < qty; i++) {
          writeRegs.push((txBytes[7 + i * 2] << 8) | txBytes[7 + i * 2 + 1]);
        }
        const authWrite = this.mockAuth.handleWrite(this.mockChannel, 0, addr, writeRegs);
        if (authWrite.handled) {
          resp =
            authWrite.exceptionCode !== undefined
              ? appendCrc16(new Uint8Array([slave, func | 0x80, authWrite.exceptionCode]))
              : appendCrc16(txBytes.slice(0, 6));
          this.splitter.push(resp);
          return;
        }
        const wlWrite = this.mockWhitelist.handleWrite(addr, writeRegs);
        if (wlWrite.handled) {
          resp =
            wlWrite.exceptionCode !== undefined
              ? appendCrc16(new Uint8Array([slave, func | 0x80, wlWrite.exceptionCode]))
              : appendCrc16(txBytes.slice(0, 6));
          this.splitter.push(resp);
          return;
        }
        for (let i = 0; i < qty; i++) {
          this.mockRegs.set(addr + i, writeRegs[i]);
          if (addr + i === 460) {
            this.mockWhitelist.setCardEnable(writeRegs[i] !== 0);
          }
        }
        resp = appendCrc16(txBytes.slice(0, 6));
      } else {
        resp = appendCrc16(new Uint8Array([slave, func | 0x80, 0x01]));
      }

      // 故意在部分响应前拼一段设备日志，演示并实时检验混合字节流分离能力
      const prefixLog = new TextEncoder().encode(
        `\x1b[90m[D/rx]\x1b[0m modbus req fc=0x${func.toString(16).padStart(2, '0')} addr=0x${addr
          .toString(16)
          .padStart(4, '0')}\r\n`
      );
      const combined = new Uint8Array(prefixLog.length + resp.length);
      combined.set(prefixLog, 0);
      combined.set(resp, prefixLog.length);
      this.splitter.push(combined);
    }, 35);
  }
}
