import type { ModbusAuthIo } from './modbusAuth';

/* 与固件 App/aevac_core/COMM/comm_api.h 与 modbus_auth.h 保持严格一致 */
export const CARD_WL_REG_STATUS_START = 0x0328;
export const CARD_WL_REG_STATUS_LEN = 8;
export const CARD_WL_REG_CMD_START = 0x0330;
export const CARD_WL_REG_CMD_LEN = 10;
export const CARD_WL_REG_SLOTS_START = 0x0380;
export const CARD_WL_REG_SLOTS_END = 0x049f;

export const CARD_WL_REGS_PER_SLOT = 9;
export const CARD_WL_MAX_PER_TYPE = 16;
export const CARD_WL_MAX_TOTAL = 32;
export const CARD_WL_DATA_MAX = 16;
export const CARD_WL_BIND_WINDOW_MAX_SEC = 300;
/** 单次 FC03 批量读取槽位数（4 槽 × 9 = 36 寄存器 = 72 字节，兼容串口与 BLE 分片） */
export const CARD_WL_READ_BATCH_SLOTS = 4;

export const CARD_WL_CMD_ADD = 0x0001;
export const CARD_WL_CMD_DEL_CARD = 0x0002;
export const CARD_WL_CMD_DEL_INDEX = 0x0003;
export const CARD_WL_CMD_CLEAR_ALL = 0xff00;

export const CardWhitelistType = {
  NONE: 0,
  LOGICAL: 1,
  UID: 2,
} as const;
export type CardWhitelistTypeValue = (typeof CardWhitelistType)[keyof typeof CardWhitelistType];

export const CardWhitelistResult = {
  IDLE: 0,
  OK: 1,
  INVALID_FORMAT: 2,
  ALREADY_EXISTS: 3,
  LIST_FULL: 4,
  NOT_FOUND: 5,
  NOT_READY: 6,
  STORAGE_ERROR: 7,
} as const;
export type CardWhitelistResultValue =
  (typeof CardWhitelistResult)[keyof typeof CardWhitelistResult];

export type CardInputKindMode = 'auto' | 'logical' | 'uid';

export interface ParsedWhitelistCard {
  cardType: typeof CardWhitelistType.LOGICAL | typeof CardWhitelistType.UID;
  dataLen: number;
  /** 固定 16 字节原始数据（UID 尾部补 0） */
  rawBytes: Uint8Array;
  /** 标准化展示卡号：逻辑卡为 16 位 ASCII；物理 UID 为大写十六进制 */
  displayId: string;
}

export interface CardWhitelistEntry extends ParsedWhitelistCard {
  slotIndex: number;
}

export interface CardWhitelistStatus {
  cardEnable: boolean;
  bindRemainingS: number;
  totalCount: number;
  logicalCount: number;
  uidCount: number;
  maxPerType: number;
  lastResult: CardWhitelistResultValue;
  revision: number;
  rawRegs: number[];
}

export interface CardWhitelistListSnapshot {
  status: CardWhitelistStatus;
  entries: CardWhitelistEntry[];
}

export function describeCardWhitelistResult(code: number): string {
  switch (code) {
    case CardWhitelistResult.IDLE:
      return '空闲';
    case CardWhitelistResult.OK:
      return '操作成功';
    case CardWhitelistResult.INVALID_FORMAT:
      return '卡号或 UID 格式/长度无效';
    case CardWhitelistResult.ALREADY_EXISTS:
      return '该卡号已在白名单中，请勿重复绑定';
    case CardWhitelistResult.LIST_FULL:
      return '该类型白名单已满（单类上限 16 张）';
    case CardWhitelistResult.NOT_FOUND:
      return '未找到指定的白名单卡';
    case CardWhitelistResult.NOT_READY:
      return '白名单卡存储未就绪';
    case CardWhitelistResult.STORAGE_ERROR:
      return 'Flash 存储写入失败';
    default:
      return `未知状态 (${code})`;
  }
}

export function formatBytesUpperHex(bytes: Uint8Array, len: number): string {
  const out: string[] = [];
  for (let i = 0; i < len; i++) {
    out.push((bytes[i] ?? 0).toString(16).padStart(2, '0').toUpperCase());
  }
  return out.join('');
}

export function formatLogicalBytes(bytes: Uint8Array): string {
  let printable = true;
  for (let i = 0; i < CARD_WL_DATA_MAX; i++) {
    const b = bytes[i] ?? 0;
    if (b < 0x20 || b > 0x7e) {
      printable = false;
      break;
    }
  }
  if (printable) {
    return new TextDecoder().decode(bytes.slice(0, CARD_WL_DATA_MAX));
  }
  return formatBytesUpperHex(bytes, CARD_WL_DATA_MAX);
}

/**
 * 解析并校验上位机输入的白名单卡号：
 * - 逻辑卡号：16 位可见 ASCII（不含空格/控制字符），且以 "61" 开头（如 6100000000000001）
 * - 物理卡 UID：4 / 7 / 10 字节十六进制（8 / 14 / 20 位 Hex，允许带空格、冒号、短横或 0x 前缀），不可全 0
 */
export function parseWhitelistCardInput(
  rawInput: string,
  mode: CardInputKindMode = 'auto'
): ParsedWhitelistCard {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('请输入要绑定的卡号或物理 UID');
  }

  const parseLogical = (): ParsedWhitelistCard => {
    const encoded = new TextEncoder().encode(trimmed);
    if (encoded.length !== CARD_WL_DATA_MAX) {
      throw new Error('逻辑卡号必须为 16 位 ASCII 字符（且以 61 开头，如 6100000000000001）');
    }
    if (encoded[0] !== 0x36 || encoded[1] !== 0x31) {
      throw new Error('逻辑卡号必须以 "61" 开头');
    }
    for (let i = 0; i < CARD_WL_DATA_MAX; i++) {
      if (encoded[i] < 0x21 || encoded[i] > 0x7e) {
        throw new Error('逻辑卡号仅支持可见 ASCII 字符（不可含空格或中文）');
      }
    }
    const rawBytes = new Uint8Array(CARD_WL_DATA_MAX);
    rawBytes.set(encoded);
    return {
      cardType: CardWhitelistType.LOGICAL,
      dataLen: CARD_WL_DATA_MAX,
      rawBytes,
      displayId: trimmed,
    };
  };

  const parseUid = (): ParsedWhitelistCard => {
    let normalized = trimmed.replace(/^0x/i, '').replace(/[\s:-]+/g, '').toUpperCase();
    if (!/^[0-9A-F]+$/.test(normalized)) {
      throw new Error('物理 UID 仅支持十六进制字符（0-9、A-F），可选空格/冒号/短横分隔');
    }
    if (normalized.length !== 8 && normalized.length !== 14 && normalized.length !== 20) {
      throw new Error('物理 UID 长度必须为 4、7 或 10 字节（即 8、14 或 20 位十六进制）');
    }
    const dataLen = normalized.length / 2;
    const rawBytes = new Uint8Array(CARD_WL_DATA_MAX);
    let nonZero = false;
    for (let i = 0; i < dataLen; i++) {
      const byteVal = parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
      rawBytes[i] = byteVal;
      if (byteVal !== 0) nonZero = true;
    }
    if (!nonZero) {
      throw new Error('物理 UID 不能为全 0');
    }
    return {
      cardType: CardWhitelistType.UID,
      dataLen,
      rawBytes,
      displayId: normalized,
    };
  };

  if (mode === 'logical') {
    return parseLogical();
  }
  if (mode === 'uid') {
    return parseUid();
  }

  // 自动识别：4/7/10B UID（8/14/20 Hex）与 16B 逻辑卡号长度互不重叠
  const strippedHex = trimmed.replace(/^0x/i, '').replace(/[\s:-]+/g, '');
  if (
    /^[0-9a-fA-F]+$/.test(strippedHex) &&
    (strippedHex.length === 8 || strippedHex.length === 14 || strippedHex.length === 20)
  ) {
    return parseUid();
  }
  if (trimmed.length === CARD_WL_DATA_MAX && trimmed.startsWith('61')) {
    return parseLogical();
  }
  throw new Error(
    '无法自动识别卡号格式：请输入 4/7/10 字节十六进制物理 UID（如 04A1B2C3），或 16 位以 61 开头的逻辑卡号（如 6100000000000001）'
  );
}

export function packCardDataToRegs(rawBytes: Uint8Array): number[] {
  const regs: number[] = [];
  for (let i = 0; i < 8; i++) {
    const hi = rawBytes[i * 2] ?? 0;
    const lo = rawBytes[i * 2 + 1] ?? 0;
    regs.push(((hi & 0xff) << 8) | (lo & 0xff));
  }
  return regs;
}

export function unpackRegsToCardBytes(regs8: number[]): Uint8Array {
  const out = new Uint8Array(CARD_WL_DATA_MAX);
  for (let i = 0; i < 8; i++) {
    const r = (regs8[i] ?? 0) & 0xffff;
    out[i * 2] = (r >>> 8) & 0xff;
    out[i * 2 + 1] = r & 0xff;
  }
  return out;
}

export function encodeWhitelistCardCmdRegs(
  opCmd: typeof CARD_WL_CMD_ADD | typeof CARD_WL_CMD_DEL_CARD,
  card: ParsedWhitelistCard
): number[] {
  const meta = ((card.cardType & 0xff) << 8) | (card.dataLen & 0xff);
  return [opCmd, meta, ...packCardDataToRegs(card.rawBytes)];
}

export function decodeWhitelistSlotRegs(
  slotIndex: number,
  regs9: number[]
): CardWhitelistEntry | null {
  if (regs9.length < CARD_WL_REGS_PER_SLOT) return null;
  const meta = regs9[0] & 0xffff;
  const cardType = (meta >>> 8) & 0xff;
  const dataLen = meta & 0xff;
  if (cardType === CardWhitelistType.NONE || dataLen === 0) {
    return null;
  }
  const rawBytes = unpackRegsToCardBytes(regs9.slice(1, 9));
  if (cardType === CardWhitelistType.LOGICAL && dataLen === CARD_WL_DATA_MAX) {
    return {
      slotIndex,
      cardType: CardWhitelistType.LOGICAL,
      dataLen,
      rawBytes,
      displayId: formatLogicalBytes(rawBytes),
    };
  }
  if (
    cardType === CardWhitelistType.UID &&
    (dataLen === 4 || dataLen === 7 || dataLen === 10)
  ) {
    return {
      slotIndex,
      cardType: CardWhitelistType.UID,
      dataLen,
      rawBytes,
      displayId: formatBytesUpperHex(rawBytes, dataLen),
    };
  }
  return null;
}

export function parseWhitelistStatusRegs(regs: number[]): CardWhitelistStatus {
  if (regs.length < CARD_WL_REG_STATUS_LEN) {
    throw new Error(`白名单状态返回长度不足 (${regs.length})`);
  }
  return {
    cardEnable: (regs[0] & 0xffff) !== 0,
    bindRemainingS: regs[1] & 0xffff,
    totalCount: regs[2] & 0xffff,
    logicalCount: regs[3] & 0xffff,
    uidCount: regs[4] & 0xffff,
    maxPerType: regs[5] & 0xffff,
    lastResult: (regs[6] & 0xffff) as CardWhitelistResultValue,
    revision: regs[7] & 0xffff,
    rawRegs: regs.slice(0, CARD_WL_REG_STATUS_LEN),
  };
}

export async function readWhitelistStatus(
  io: ModbusAuthIo,
  slave: number
): Promise<CardWhitelistStatus> {
  const res = await io.readRegisters(
    slave,
    3,
    CARD_WL_REG_STATUS_START,
    CARD_WL_REG_STATUS_LEN,
    '读白名单状态 (0x0328×8)'
  );
  if (!res.ok || !res.registers || res.registers.length < CARD_WL_REG_STATUS_LEN) {
    throw new Error(res.exceptionMessage ?? '读取白名单状态失败');
  }
  return parseWhitelistStatusRegs(res.registers);
}

/**
 * 查询全部已绑定白名单卡（先读状态获取总数与版本号，再按批次仅读取有效槽位）。
 * 若读取过程中版本号变化（并发刷卡或修改），自动重读一次以确保快照一致。
 */
export async function listWhitelistCards(
  io: ModbusAuthIo,
  slave: number
): Promise<CardWhitelistListSnapshot> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const status = await readWhitelistStatus(io, slave);
    const total = Math.min(status.totalCount, CARD_WL_MAX_TOTAL);
    if (total === 0) {
      return { status, entries: [] };
    }

    const entries: CardWhitelistEntry[] = [];
    for (let slot = 0; slot < total; slot += CARD_WL_READ_BATCH_SLOTS) {
      const batchSlots = Math.min(CARD_WL_READ_BATCH_SLOTS, total - slot);
      const startAddr = CARD_WL_REG_SLOTS_START + slot * CARD_WL_REGS_PER_SLOT;
      const qty = batchSlots * CARD_WL_REGS_PER_SLOT;
      const res = await io.readRegisters(
        slave,
        3,
        startAddr,
        qty,
        `读白名单卡号 槽位 #${slot + 1}~#${slot + batchSlots}`
      );
      if (!res.ok || !res.registers || res.registers.length < qty) {
        throw new Error(res.exceptionMessage ?? `读取白名单卡槽位 #${slot + 1} 失败`);
      }
      for (let i = 0; i < batchSlots; i++) {
        const entry = decodeWhitelistSlotRegs(
          slot + i,
          res.registers.slice(i * CARD_WL_REGS_PER_SLOT, (i + 1) * CARD_WL_REGS_PER_SLOT)
        );
        if (entry) {
          entries.push(entry);
        }
      }
    }

    if (total <= CARD_WL_READ_BATCH_SLOTS || attempt === 1) {
      return { status, entries };
    }
    const after = await readWhitelistStatus(io, slave);
    if (after.revision === status.revision && after.totalCount === status.totalCount) {
      return { status: after, entries };
    }
  }
  const fallbackStatus = await readWhitelistStatus(io, slave);
  return { status: fallbackStatus, entries: [] };
}

async function resolveCommandFailure(
  io: ModbusAuthIo,
  slave: number,
  actionLabel: string,
  rawError?: string
): Promise<never> {
  // 权限不足 (0x04) 或地址被拒 (0x02) 直接透传，不误判为业务结果码
  if (rawError && (rawError.includes('0x02') || rawError.includes('0x04'))) {
    throw new Error(`${actionLabel}失败：${rawError}`);
  }
  try {
    const st = await readWhitelistStatus(io, slave);
    if (st.lastResult !== CardWhitelistResult.IDLE && st.lastResult !== CardWhitelistResult.OK) {
      throw new Error(`${actionLabel}失败：${describeCardWhitelistResult(st.lastResult)}`);
    }
  } catch (inner) {
    if (inner instanceof Error && inner.message.startsWith(`${actionLabel}失败：`)) {
      throw inner;
    }
  }
  throw new Error(`${actionLabel}失败：${rawError ?? '设备拒绝'}`);
}

export async function bindWhitelistCard(
  io: ModbusAuthIo,
  slave: number,
  card: ParsedWhitelistCard
): Promise<void> {
  const regs = encodeWhitelistCardCmdRegs(CARD_WL_CMD_ADD, card);
  try {
    const res = await io.writeMultiple(
      slave,
      CARD_WL_REG_CMD_START,
      regs,
      `绑定白名单卡 (${card.cardType === CardWhitelistType.LOGICAL ? '逻辑卡' : 'UID'} ${card.displayId})`
    );
    if (!res.ok) {
      await resolveCommandFailure(io, slave, '绑定白名单卡', res.exceptionMessage);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('绑定白名单卡失败：')) throw err;
    await resolveCommandFailure(io, slave, '绑定白名单卡', msg);
  }
}

export async function deleteWhitelistCard(
  io: ModbusAuthIo,
  slave: number,
  card: ParsedWhitelistCard
): Promise<void> {
  const regs = encodeWhitelistCardCmdRegs(CARD_WL_CMD_DEL_CARD, card);
  try {
    const res = await io.writeMultiple(
      slave,
      CARD_WL_REG_CMD_START,
      regs,
      `删除白名单卡 (${card.cardType === CardWhitelistType.LOGICAL ? '逻辑卡' : 'UID'} ${card.displayId})`
    );
    if (!res.ok) {
      await resolveCommandFailure(io, slave, '删除白名单卡', res.exceptionMessage);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('删除白名单卡失败：')) throw err;
    await resolveCommandFailure(io, slave, '删除白名单卡', msg);
  }
}

export async function deleteWhitelistCardByIndex(
  io: ModbusAuthIo,
  slave: number,
  slotIndex: number
): Promise<void> {
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= CARD_WL_MAX_TOTAL) {
    throw new Error(`无效槽位索引: ${slotIndex}`);
  }
  try {
    const res = await io.writeMultiple(
      slave,
      CARD_WL_REG_CMD_START,
      [CARD_WL_CMD_DEL_INDEX, slotIndex],
      `按索引删除白名单卡 (#${slotIndex + 1})`
    );
    if (!res.ok) {
      await resolveCommandFailure(io, slave, '删除白名单卡', res.exceptionMessage);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('删除白名单卡失败：')) throw err;
    await resolveCommandFailure(io, slave, '删除白名单卡', msg);
  }
}

export async function clearAllWhitelistCards(io: ModbusAuthIo, slave: number): Promise<void> {
  try {
    const res = await io.writeSingle(
      slave,
      6,
      CARD_WL_REG_CMD_START,
      CARD_WL_CMD_CLEAR_ALL,
      '清空全部白名单卡 (0x0330=0xFF00)'
    );
    if (!res.ok) {
      await resolveCommandFailure(io, slave, '清空全部白名单卡', res.exceptionMessage);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('清空全部白名单卡失败：')) throw err;
    await resolveCommandFailure(io, slave, '清空全部白名单卡', msg);
  }
}

export async function setWhitelistBindWindow(
  io: ModbusAuthIo,
  slave: number,
  seconds: number
): Promise<void> {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > CARD_WL_BIND_WINDOW_MAX_SEC) {
    throw new Error(`刷卡绑定窗口时长必须为 0~${CARD_WL_BIND_WINDOW_MAX_SEC} 秒`);
  }
  const res = await io.writeSingle(
    slave,
    6,
    CARD_WL_REG_STATUS_START + 1,
    seconds,
    seconds > 0 ? `开启刷卡绑定窗口 (${seconds}s)` : '关闭刷卡绑定窗口'
  );
  if (!res.ok) {
    throw new Error(res.exceptionMessage ?? '设置刷卡绑定窗口失败');
  }
}
