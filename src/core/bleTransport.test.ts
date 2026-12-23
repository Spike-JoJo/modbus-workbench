import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLE_MODBUS_DEFAULTS,
  formatBleErrorMessage,
  SerialModbusManager,
  toCanonicalBleUuid,
} from './serialManager';
import { appendCrc16 } from './modbusRtu';
import type {
  WebBluetoothDevice,
  WebBluetoothRemoteGATTCharacteristic,
  WebBluetoothRemoteGATTServer,
  WebBluetoothRemoteGATTService,
  WebBluetoothRequestDeviceOptions,
} from '../types/serial';

class MockBleCharacteristic extends EventTarget implements WebBluetoothRemoteGATTCharacteristic {
  readonly uuid: string;
  value: DataView | null = null;
  writes: Uint8Array[] = [];
  notificationsStarted = false;
  notificationsStopped = false;
  onWrite?: (chunk: Uint8Array) => void;

  constructor(uuid: string) {
    super();
    this.uuid = uuid;
  }

  async startNotifications(): Promise<WebBluetoothRemoteGATTCharacteristic> {
    this.notificationsStarted = true;
    return this;
  }

  async stopNotifications(): Promise<WebBluetoothRemoteGATTCharacteristic> {
    this.notificationsStopped = true;
    return this;
  }

  async writeValueWithResponse(value: BufferSource): Promise<void> {
    const view =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const copy = new Uint8Array(view);
    this.writes.push(copy);
    this.onWrite?.(copy);
  }

  emitNotify(bytes: Uint8Array): void {
    const copy = new Uint8Array(bytes);
    this.value = new DataView(copy.buffer);
    this.dispatchEvent(new Event('characteristicvaluechanged'));
  }
}

class MockBleDevice extends EventTarget implements WebBluetoothDevice {
  readonly id = 'mock-esp-ble-1';
  readonly name = 'AEV_000123';
  connected = false;
  readonly writeChar = new MockBleCharacteristic(BLE_MODBUS_DEFAULTS.writeCharUuid);
  readonly notifyChar = new MockBleCharacteristic(BLE_MODBUS_DEFAULTS.notifyCharUuid);

  readonly gatt: WebBluetoothRemoteGATTServer = {
    get connected(): boolean {
      return selfDevice.connected;
    },
    connect: async (): Promise<WebBluetoothRemoteGATTServer> => {
      selfDevice.connected = true;
      return selfDevice.gatt;
    },
    disconnect: (): void => {
      selfDevice.connected = false;
    },
    getPrimaryService: async (svc): Promise<WebBluetoothRemoteGATTService> => {
      if (svc !== BLE_MODBUS_DEFAULTS.serviceUuid) {
        throw new Error(`Unexpected service ${String(svc)}`);
      }
      return {
        uuid: BLE_MODBUS_DEFAULTS.serviceUuid,
        getCharacteristic: async (ch) => {
          if (ch === BLE_MODBUS_DEFAULTS.writeCharUuid) return selfDevice.writeChar;
          if (ch === BLE_MODBUS_DEFAULTS.notifyCharUuid) return selfDevice.notifyChar;
          throw new Error(`Unexpected char ${String(ch)}`);
        },
      };
    },
  };

  constructor() {
    super();
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    selfDevice = this;
  }

  simulatePeerDisconnect(): void {
    this.connected = false;
    this.dispatchEvent(new Event('gattserverdisconnected'));
  }
}

let selfDevice: MockBleDevice;

describe('SerialModbusManager Web Bluetooth mode', () => {
  const originalNavigator = globalThis.navigator;

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
    });
  });

  function installMockBluetooth(
    requestDevice: (opts: WebBluetoothRequestDeviceOptions) => Promise<WebBluetoothDevice>,
    userAgent = 'Mozilla/5.0 Chrome/131.0'
  ) {
    const spy = vi.fn(requestDevice);
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        ...originalNavigator,
        userAgent,
        bluetooth: { requestDevice: spy },
      },
      configurable: true,
    });
    return spy;
  }

  it('canonicalizes 16-bit numeric/hex UUIDs to 128-bit lowercase strings and translates Bluefy error 2', () => {
    expect(toCanonicalBleUuid(0xa002)).toBe('0000a002-0000-1000-8000-00805f9b34fb');
    expect(toCanonicalBleUuid('0xC305')).toBe('0000c305-0000-1000-8000-00805f9b34fb');
    expect(toCanonicalBleUuid('a002')).toBe('0000a002-0000-1000-8000-00805f9b34fb');
    expect(formatBleErrorMessage(2)).toContain('错误码 2');
    expect(formatBleErrorMessage('2')).toContain('Bluefy');
  });

  it('uses acceptAllDevices + canonical 128-bit optionalServices on iOS Bluefy', async () => {
    const device = new MockBleDevice();
    const requestDevice = installMockBluetooth(
      async () => device,
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Bluefy'
    );

    const manager = new SerialModbusManager({
      onStateChange: () => {},
      onLog: () => {},
      onPacket: () => {},
    });

    await manager.connectWebBluetooth();
    expect(requestDevice).toHaveBeenCalledTimes(1);
    expect(requestDevice).toHaveBeenCalledWith({
      acceptAllDevices: true,
      optionalServices: ['0000a002-0000-1000-8000-00805f9b34fb'],
    });
    expect(manager.getState().connected).toBe(true);
    await manager.disconnect();
  });

  it('falls back to acceptAllDevices if desktop filter request rejects with numeric error 2', async () => {
    const device = new MockBleDevice();
    let call = 0;
    const requestDevice = installMockBluetooth(async () => {
      call++;
      if (call === 1) throw 2;
      return device;
    });

    const manager = new SerialModbusManager({
      onStateChange: () => {},
      onLog: () => {},
      onPacket: () => {},
    });

    await manager.connectWebBluetooth();
    expect(requestDevice).toHaveBeenCalledTimes(2);
    expect(requestDevice).toHaveBeenNthCalledWith(1, {
      filters: [{ services: ['0000a002-0000-1000-8000-00805f9b34fb'] }, { namePrefix: 'AEV' }],
      optionalServices: ['0000a002-0000-1000-8000-00805f9b34fb'],
    });
    expect(requestDevice).toHaveBeenNthCalledWith(2, {
      acceptAllDevices: true,
      optionalServices: ['0000a002-0000-1000-8000-00805f9b34fb'],
    });
    await manager.disconnect();
  });

  it('connects over BLE, chunks long FC10 writes to 20 bytes, reassembles multi-chunk Notify responses, and restores timing on disconnect', async () => {
    const device = new MockBleDevice();
    const requestDevice = installMockBluetooth(async () => device);

    const manager = new SerialModbusManager({
      onStateChange: () => {},
      onLog: () => {},
      onPacket: () => {},
    });

    expect(SerialModbusManager.isWebBluetoothSupported()).toBe(true);
    await manager.connectWebBluetooth();

    expect(requestDevice).toHaveBeenCalledWith({
      filters: [{ services: ['0000a002-0000-1000-8000-00805f9b34fb'] }, { namePrefix: 'AEV' }],
      optionalServices: ['0000a002-0000-1000-8000-00805f9b34fb'],
    });
    expect(device.notifyChar.notificationsStarted).toBe(true);
    expect(manager.getState().connected).toBe(true);
    expect(manager.getState().mode).toBe('webble');
    expect(manager.getState().portLabel).toBe('BLE AEV_000123');
    expect(manager.getState().timeoutMs).toBeGreaterThanOrEqual(1500);
    expect(manager.getState().frameGapMs).toBeGreaterThanOrEqual(80);

    // 1. Write 20 registers (FC10 = 9 + 40 = 49 bytes -> chunks [20, 20, 9])
    const regs = Array.from({ length: 20 }, (_, i) => 0x1000 + i);
    const rxBuf: number[] = [];
    device.writeChar.onWrite = (chunk) => {
      rxBuf.push(...chunk);
      if (rxBuf.length === 49) {
        const ack = appendCrc16(new Uint8Array([0x01, 0x10, 0x00, 0x6c, 0x00, 0x14]));
        device.notifyChar.emitNotify(ack);
      }
    };

    const writeRes = await manager.writeMultiple(1, 108, regs);
    expect(writeRes.ok).toBe(true);
    expect(device.writeChar.writes.map((c) => c.length)).toEqual([20, 20, 9]);

    // 2. Read 12 registers (FC03 response = 5 + 24 = 29 bytes -> split into [20, 9] Notify packets)
    device.writeChar.writes = [];
    device.writeChar.onWrite = () => {
      const payload = [0x01, 0x03, 24];
      for (let i = 0; i < 12; i++) {
        payload.push((i >> 8) & 0xff, i & 0xff);
      }
      const resp = appendCrc16(new Uint8Array(payload));
      device.notifyChar.emitNotify(resp.slice(0, 20));
      setTimeout(() => device.notifyChar.emitNotify(resp.slice(20)), 10);
    };

    const readRes = await manager.readRegisters(1, 3, 10, 12);
    expect(readRes.ok).toBe(true);
    expect(readRes.registers).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

    // 3. Disconnect restores previous serial timeout/frameGap
    await manager.disconnect();
    expect(manager.getState().connected).toBe(false);
    expect(device.connected).toBe(false);
    expect(manager.getState().timeoutMs).toBe(600);
    expect(manager.getState().frameGapMs).toBe(30);
  });

  it('auto-cleans up on peer gattserverdisconnected event', async () => {
    const device = new MockBleDevice();
    installMockBluetooth(async () => device);

    const manager = new SerialModbusManager({
      onStateChange: () => {},
      onLog: () => {},
      onPacket: () => {},
    });

    await manager.connectWebBluetooth();
    expect(manager.getState().connected).toBe(true);

    device.simulatePeerDisconnect();
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.getState().connected).toBe(false);
  });
});
