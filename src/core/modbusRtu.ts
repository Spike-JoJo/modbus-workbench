import type { ModbusFunctionCode, RegisterDef, RegisterSegment } from '../types/protocol';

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

export function getRegisterSegments(reg: RegisterDef): RegisterSegment[] {
  if (reg.segments && reg.segments.length > 0) {
    return reg.segments;
  }
  return [{ address: reg.address, length: reg.length, code: reg.code }];
}

export function formatRegisterAddressSummary(reg: RegisterDef): string {
  const segs = getRegisterSegments(reg);
  return segs.map((s) => formatAddressHex(s.address)).join(' + ');
}

export interface BatchReadSlice {
  reg: RegisterDef;
  chunkOffset: number;
  targetOffset: number;
  length: number;
  segmentIndex: number;
  segmentCount: number;
}

export interface BatchReadChunk {
  func: ModbusFunctionCode;
  startAddress: number;
  quantity: number;
  registers: RegisterDef[];
  slices: BatchReadSlice[];
}

/**
 * 将可读寄存器按功能码和严格相邻地址合并为批量读块（不跨越未定义地址空洞，避免从机返回异常 02）；
 * 分段寄存器自动拆分为多段切片参与规划，读取完成后按 targetOffset 拼接。
 */
export function planBatchReadChunks(registers: RegisterDef[], maxRegsPerChunk = 48): BatchReadChunk[] {
  interface ReadSegmentEntry {
    reg: RegisterDef;
    func: ModbusFunctionCode;
    address: number;
    length: number;
    targetOffset: number;
    segmentIndex: number;
    segmentCount: number;
  }

  const entries: ReadSegmentEntry[] = [];
  for (const reg of registers) {
    if (reg.access === 'wo') continue;
    const func: ModbusFunctionCode = reg.readFunc ?? 3;
    const segs = getRegisterSegments(reg);
    let targetOffset = 0;
    segs.forEach((seg, segIdx) => {
      entries.push({
        reg,
        func,
        address: seg.address,
        length: seg.length,
        targetOffset,
        segmentIndex: segIdx,
        segmentCount: segs.length,
      });
      targetOffset += seg.length;
    });
  }

  entries.sort((a, b) => a.func - b.func || a.address - b.address);

  const chunks: BatchReadChunk[] = [];

  for (const entry of entries) {
    const last = chunks[chunks.length - 1];
    if (
      last &&
      last.func === entry.func &&
      last.startAddress + last.quantity === entry.address &&
      last.quantity + entry.length <= maxRegsPerChunk
    ) {
      const chunkOffset = entry.address - last.startAddress;
      last.quantity += entry.length;
      if (!last.registers.some((r) => r.id === entry.reg.id)) {
        last.registers.push(entry.reg);
      }
      last.slices.push({
        reg: entry.reg,
        chunkOffset,
        targetOffset: entry.targetOffset,
        length: entry.length,
        segmentIndex: entry.segmentIndex,
        segmentCount: entry.segmentCount,
      });
    } else {
      chunks.push({
        func: entry.func,
        startAddress: entry.address,
        quantity: entry.length,
        registers: [entry.reg],
        slices: [
          {
            reg: entry.reg,
            chunkOffset: 0,
            targetOffset: entry.targetOffset,
            length: entry.length,
            segmentIndex: entry.segmentIndex,
            segmentCount: entry.segmentCount,
          },
        ],
      });
    }
  }

  return chunks;
}

export interface BatchWriteItem {
  reg: RegisterDef;
  regs: number[];
  segmentIndex?: number;
  segmentCount?: number;
}

export interface BatchWriteChunk {
  func: ModbusFunctionCode;
  startAddress: number;
  regs: number[];
  items: BatchWriteItem[];
}

/**
 * 规划批量写块：isolatedWrite 及分段寄存器各段保持独立写入（按原址→扩展址顺序）；
 * 相邻的普通单段寄存器自动合并为 0x10 写多寄存器。
 */
export function planBatchWriteChunks(items: BatchWriteItem[], maxRegsPerChunk = 48): BatchWriteChunk[] {
  interface WriteSegmentEntry {
    reg: RegisterDef;
    address: number;
    regs: number[];
    segmentIndex: number;
    segmentCount: number;
    isolated: boolean;
  }

  const expanded: WriteSegmentEntry[] = [];
  for (const item of items) {
    const segs = getRegisterSegments(item.reg);
    const isSegmented = segs.length > 1;
    let offset = 0;
    segs.forEach((seg, segIdx) => {
      expanded.push({
        reg: item.reg,
        address: seg.address,
        regs: item.regs.slice(offset, offset + seg.length),
        segmentIndex: segIdx,
        segmentCount: segs.length,
        isolated: Boolean(item.reg.isolatedWrite) || isSegmented,
      });
      offset += seg.length;
    });
  }

  expanded.sort((a, b) => a.address - b.address);
  const chunks: BatchWriteChunk[] = [];

  for (const entry of expanded) {
    const last = chunks[chunks.length - 1];
    const chunkItem: BatchWriteItem = {
      reg: entry.reg,
      regs: entry.regs,
      segmentIndex: entry.segmentIndex,
      segmentCount: entry.segmentCount,
    };
    const lastHasIsolated = last
      ? last.items.some((i) => Boolean(i.reg.isolatedWrite) || (i.segmentCount ?? 1) > 1)
      : false;
    const canMerge =
      !entry.isolated &&
      Boolean(last) &&
      !lastHasIsolated &&
      last.startAddress + last.regs.length === entry.address &&
      last.regs.length + entry.regs.length <= maxRegsPerChunk;

    if (canMerge && last) {
      last.func = 16;
      last.regs = [...last.regs, ...entry.regs];
      last.items.push(chunkItem);
    } else {
      const defaultFunc: ModbusFunctionCode =
        entry.reg.writeFunc ?? (entry.regs.length === 1 ? 6 : 16);
      chunks.push({
        func: entry.regs.length > 1 ? 16 : defaultFunc,
        startAddress: entry.address,
        regs: [...entry.regs],
        items: [chunkItem],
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
