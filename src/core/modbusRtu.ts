import type { ModbusFunctionCode, RegisterDef } from '../types/protocol';

export const MODBUS_EXCEPTION_NAMES: Record<number, string> = {
  0x01: '非法功能码 (Illegal Function)',
  0x02: '非法数据地址 (Illegal Data Address)',
  0x03: '非法数据值 (Illegal Data Value)',
  0x04: '从站设备故障 (Server Device Failure)',
  0x05: '已确认，处理中 (Acknowledge)',
  0x06: '从站设备忙 (Server Device Busy)',
  0x08: '存储奇偶校验错误',
  0x0a: '网关路径不可用',
  0x0b: '网关目标设备无响应',
};

export function crc16Modbus(data: Uint8Array, length = data.length): number {
  let crc = 0xffff;
  for (let i = 0; i < length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x0001) !== 0) {
        crc = (crc >>> 1) ^ 0xa001;
      } else {
        crc = crc >>> 1;
      }
    }
  }
  return crc & 0xffff;
}

export function verifyCrc16(frame: Uint8Array): boolean {
  if (frame.length < 4) return false;
  const expected = crc16Modbus(frame, frame.length - 2);
  const actual = frame[frame.length - 2] | (frame[frame.length - 1] << 8);
  return expected === actual;
}

export function appendCrc16(payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(payload.length + 2);
  frame.set(payload, 0);
  const crc = crc16Modbus(payload);
  frame[payload.length] = crc & 0xff;
  frame[payload.length + 1] = (crc >>> 8) & 0xff;
  return frame;
}

export function buildReadRequest(
  slave: number,
  func: ModbusFunctionCode,
  startAddress: number,
  quantity: number
): Uint8Array {
  const payload = new Uint8Array([
    slave & 0xff,
    func & 0xff,
    (startAddress >>> 8) & 0xff,
    startAddress & 0xff,
    (quantity >>> 8) & 0xff,
    quantity & 0xff,
  ]);
  return appendCrc16(payload);
}

export function buildWriteSingleRequest(
  slave: number,
  func: ModbusFunctionCode,
  address: number,
  value: number
): Uint8Array {
  const payload = new Uint8Array([
    slave & 0xff,
    func & 0xff,
    (address >>> 8) & 0xff,
    address & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
  return appendCrc16(payload);
}

export function buildWriteMultipleRegistersRequest(
  slave: number,
  startAddress: number,
  regs: number[]
): Uint8Array {
  const byteCount = regs.length * 2;
  const payload = new Uint8Array(7 + byteCount);
  payload[0] = slave & 0xff;
  payload[1] = 0x10;
  payload[2] = (startAddress >>> 8) & 0xff;
  payload[3] = startAddress & 0xff;
  payload[4] = (regs.length >>> 8) & 0xff;
  payload[5] = regs.length & 0xff;
  payload[6] = byteCount & 0xff;
  for (let i = 0; i < regs.length; i++) {
    payload[7 + i * 2] = (regs[i] >>> 8) & 0xff;
    payload[7 + i * 2 + 1] = regs[i] & 0xff;
  }
  return appendCrc16(payload);
}

export interface ParsedModbusResponse {
  ok: boolean;
  slave: number;
  func: number;
  isException: boolean;
  exceptionCode?: number;
  exceptionMessage?: string;
  registers?: number[];
  coils?: number[];
  raw: Uint8Array;
}

export function parseModbusResponse(frame: Uint8Array): ParsedModbusResponse {
  if (frame.length < 5 || !verifyCrc16(frame)) {
    return {
      ok: false,
      slave: frame[0] ?? 0,
      func: frame[1] ?? 0,
      isException: false,
      exceptionMessage: 'CRC-16 校验失败或帧长度不足',
      raw: frame,
    };
  }

  const slave = frame[0];
  const func = frame[1];

  if ((func & 0x80) !== 0) {
    const code = frame[2];
    const msg = MODBUS_EXCEPTION_NAMES[code] ?? `未知异常码 0x${code.toString(16).toUpperCase()}`;
    return {
      ok: false,
      slave,
      func: func & 0x7f,
      isException: true,
      exceptionCode: code,
      exceptionMessage: `异常 0x${code.toString(16).padStart(2, '0').toUpperCase()}: ${msg}`,
      raw: frame,
    };
  }

  if (func === 0x03 || func === 0x04) {
    const byteCount = frame[2];
    if (frame.length !== 5 + byteCount || byteCount % 2 !== 0) {
      return {
        ok: false,
        slave,
        func,
        isException: false,
        exceptionMessage: '读响应字节长度不匹配',
        raw: frame,
      };
    }
    const registers: number[] = [];
    for (let i = 0; i < byteCount; i += 2) {
      registers.push((frame[3 + i] << 8) | frame[3 + i + 1]);
    }
    return { ok: true, slave, func, isException: false, registers, raw: frame };
  }

  if (func === 0x01 || func === 0x02) {
    const byteCount = frame[2];
    const coils: number[] = [];
    for (let i = 0; i < byteCount; i++) {
      const b = frame[3 + i];
      for (let bit = 0; bit < 8; bit++) {
        coils.push((b >>> bit) & 1);
      }
    }
    return { ok: true, slave, func, isException: false, coils, raw: frame };
  }

  if (func === 0x05 || func === 0x06 || func === 0x0f || func === 0x10) {
    return { ok: true, slave, func, isException: false, raw: frame };
  }

  return {
    ok: false,
    slave,
    func,
    isException: false,
    exceptionMessage: `未支持的功能码 0x${func.toString(16).toUpperCase()}`,
    raw: frame,
  };
}

export interface BatchReadChunk {
  func: ModbusFunctionCode;
  startAddress: number;
  quantity: number;
  registers: RegisterDef[];
}

/**
 * 将可读寄存器按功能码和严格相邻地址合并为批量读块（不跨越未定义地址空洞，避免从机返回异常 02）
 */
export function planBatchReadChunks(registers: RegisterDef[], maxRegsPerChunk = 48): BatchReadChunk[] {
  const readable = registers
    .filter((r) => r.access !== 'wo')
    .slice()
    .sort((a, b) => (a.readFunc ?? 3) - (b.readFunc ?? 3) || a.address - b.address);

  const chunks: BatchReadChunk[] = [];

  for (const reg of readable) {
    const func: ModbusFunctionCode = reg.readFunc ?? 3;
    const last = chunks[chunks.length - 1];
    if (
      last &&
      last.func === func &&
      last.startAddress + last.quantity === reg.address &&
      last.quantity + reg.length <= maxRegsPerChunk
    ) {
      last.quantity += reg.length;
      last.registers.push(reg);
    } else {
      chunks.push({
        func,
        startAddress: reg.address,
        quantity: reg.length,
        registers: [reg],
      });
    }
  }

  return chunks;
}

export interface BatchWriteItem {
  reg: RegisterDef;
  regs: number[];
}

export interface BatchWriteChunk {
  func: ModbusFunctionCode;
  startAddress: number;
  regs: number[];
  items: BatchWriteItem[];
}

/**
 * 规划批量写块：isolatedWrite 寄存器保持独立写入；相邻的普通寄存器自动合并为 0x10 写多寄存器
 */
export function planBatchWriteChunks(items: BatchWriteItem[], maxRegsPerChunk = 48): BatchWriteChunk[] {
  const sorted = items.slice().sort((a, b) => a.reg.address - b.reg.address);
  const chunks: BatchWriteChunk[] = [];

  for (const item of sorted) {
    const last = chunks[chunks.length - 1];
    const canMerge =
      !item.reg.isolatedWrite &&
      last &&
      !last.items.some((i) => i.reg.isolatedWrite) &&
      last.startAddress + last.regs.length === item.reg.address &&
      last.regs.length + item.regs.length <= maxRegsPerChunk;

    if (canMerge) {
      last.func = 16;
      last.regs = [...last.regs, ...item.regs];
      last.items.push(item);
    } else {
      const defaultFunc: ModbusFunctionCode =
        item.reg.writeFunc ?? (item.regs.length === 1 ? 6 : 16);
      chunks.push({
        func: item.regs.length > 1 ? 16 : defaultFunc,
        startAddress: item.reg.address,
        regs: [...item.regs],
        items: [item],
      });
    }
  }

  return chunks;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join(' ');
}

export function formatAddressHex(addr: number): string {
  return `0x${addr.toString(16).padStart(4, '0').toUpperCase()}`;
}
