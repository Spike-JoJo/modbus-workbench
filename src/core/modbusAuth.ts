import { sha256BytesFallback } from './accessControl';
import type { ParsedModbusResponse } from './modbusRtu';
import type { ModbusFunctionCode } from '../types/protocol';

/* 与固件 App/aevac_core/modbus/modbus_auth.h 保持严格一致 */
export const MODBUS_AUTH_REG_STATUS_START = 0x0340;
export const MODBUS_AUTH_REG_STATUS_LEN = 6;
export const MODBUS_AUTH_REG_NONCE_START = 0x0346;
export const MODBUS_AUTH_REG_NONCE_LEN = 4;
export const MODBUS_AUTH_REG_LOGIN_START = 0x034a;
export const MODBUS_AUTH_REG_LOGIN_LEN = 5;
export const MODBUS_AUTH_REG_CMD = 0x034f;
export const MODBUS_AUTH_REG_REC_START = 0x0350;
export const MODBUS_AUTH_REG_REC_LEN = 12;
export const MODBUS_AUTH_REG_PIN_START = 0x0360;
export const MODBUS_AUTH_REG_PIN_LEN = 9;

export const MODBUS_AUTH_CMD_CONFIRM_RECOVERY = 0x0001;
export const MODBUS_AUTH_CMD_REGEN_RECOVERY = 0x0002;
export const MODBUS_AUTH_CMD_UART_RESET_AUTH = 0xff00;

export const MODBUS_AUTH_PIN_OP_INIT = 1;
export const MODBUS_AUTH_PIN_OP_CHANGE = 2;

export const BLE_PIN_LENGTH = 6;
export const BLE_RECOVERY_LENGTH = 16;
export const BLE_RECOVERY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export const ModbusAuthRole = {
  L0: 0,
  L1_USER: 1,
  L2_OM: 2,
  L3_FACTORY: 3,
  L1_RECOVERY: 4,
} as const;
export type ModbusAuthRoleValue = (typeof ModbusAuthRole)[keyof typeof ModbusAuthRole];

export const ModbusAuthResult = {
  IDLE: 0,
  OK: 1,
  BAD_CREDENTIAL: 2,
  NONCE_INVALID: 3,
  LOCKED_OUT: 4,
  ROLE_FORBIDDEN: 5,
  PIN_NOT_SET: 6,
  SETUP_EXPIRED: 7,
  BAD_FORMAT: 8,
  NO_RECOVERY_KEY: 9,
} as const;
export type ModbusAuthResultValue = (typeof ModbusAuthResult)[keyof typeof ModbusAuthResult];

export const BleRecoveryState = {
  NONE: 0,
  PENDING_SAVE: 1,
  CONFIRMED: 2,
} as const;
export type BleRecoveryStateValue = (typeof BleRecoveryState)[keyof typeof BleRecoveryState];

export const AUTH_FLAG_PIN_SET = 1 << 0;
export const AUTH_FLAG_SETUP_OPEN = 1 << 1;
export const AUTH_FLAG_REC_STATE_MASK = 3 << 2;
export const AUTH_FLAG_REC_STATE_POS = 2;
export const AUTH_FLAG_CHANNEL_BLE = 1 << 4;
export const AUTH_FLAG_LOCKED_OUT = 1 << 5;

export interface DeviceAuthStatus {
  role: ModbusAuthRoleValue;
  authResult: ModbusAuthResultValue;
  flags: number;
  pinConfigured: boolean;
  setupWindowOpen: boolean;
  recoveryState: BleRecoveryStateValue;
  channelIsBle: boolean;
  lockedOut: boolean;
  sessionTtlS: number;
  lockoutRemainS: number;
  setupRemainS: number;
}

export interface DeviceAuthSession {
  status: DeviceAuthStatus;
  sessionSecret: string;
  sessionNonce: Uint8Array;
}

export interface ModbusAuthIo {
  readRegisters(
    slave: number,
    func: ModbusFunctionCode,
    startAddress: number,
    quantity: number,
    summary?: string
  ): Promise<ParsedModbusResponse>;
  writeSingle(
    slave: number,
    func: ModbusFunctionCode,
    address: number,
    value: number,
    summary?: string
  ): Promise<ParsedModbusResponse>;
  writeMultiple(
    slave: number,
    startAddress: number,
    regs: number[],
    summary?: string
  ): Promise<ParsedModbusResponse>;
}

const ASCII_ENCODER = new TextEncoder();

export function asciiBytes(str: string): Uint8Array {
  return ASCII_ENCODER.encode(str);
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/** RFC 2104 HMAC-SHA256，与固件 infra_sha256.c utils_hmac_sha256 逐字节一致（纯 TS，兼容 HTTP/Bluefy） */
export function hmacSha256Bytes(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const blockSize = 64;
  const keyBlock = new Uint8Array(blockSize);
  if (key.length > blockSize) {
    keyBlock.set(sha256BytesFallback(key), 0);
  } else {
    keyBlock.set(key, 0);
  }

  const ipad = new Uint8Array(blockSize);
  const opad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    ipad[i] = keyBlock[i] ^ 0x36;
    opad[i] = keyBlock[i] ^ 0x5c;
  }

  const innerHash = sha256BytesFallback(concatBytes(ipad, msg));
  return sha256BytesFallback(concatBytes(opad, innerHash));
}

export function randomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < len; i++) {
    out[i] = Math.floor(Math.random() * 256) & 0xff;
  }
  return out;
}

export function packBytesBeToRegs(bytes: Uint8Array): number[] {
  if (bytes.length % 2 !== 0) {
    throw new Error('packBytesBeToRegs 需要偶数字节长度');
  }
  const regs: number[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    regs.push(((bytes[i] << 8) | bytes[i + 1]) & 0xffff);
  }
  return regs;
}

export function unpackRegsBeToBytes(regs: number[]): Uint8Array {
  const out = new Uint8Array(regs.length * 2);
  for (let i = 0; i < regs.length; i++) {
    out[i * 2] = (regs[i] >>> 8) & 0xff;
    out[i * 2 + 1] = regs[i] & 0xff;
  }
  return out;
}

export function isValidBlePin(pin: string): boolean {
  return /^\d{6}$/.test(pin);
}

export function normalizeRecoveryKey(input: string): string {
  return input.replace(/[\s-]+/g, '').toUpperCase();
}

export function isValidRecoveryKey(key: string): boolean {
  const normalized = normalizeRecoveryKey(key);
  if (normalized.length !== BLE_RECOVERY_LENGTH) return false;
  for (let i = 0; i < normalized.length; i++) {
    if (!BLE_RECOVERY_ALPHABET.includes(normalized[i])) return false;
  }
  return true;
}

export function formatRecoveryKey(key: string): string {
  const normalized = normalizeRecoveryKey(key);
  return normalized.replace(/(.{4})(?=.)/g, '$1-');
}

export function getAuthRoleLabel(role: number): string {
  switch (role) {
    case ModbusAuthRole.L0:
      return 'L0 未认证 (只读)';
    case ModbusAuthRole.L1_USER:
      return 'L1 用户已认证';
    case ModbusAuthRole.L2_OM:
      return 'L2 运维 (预留)';
    case ModbusAuthRole.L3_FACTORY:
      return 'L3 工厂 (预留)';
    case ModbusAuthRole.L1_RECOVERY:
      return '恢复模式 (仅改 PIN)';
    default:
      return `未知角色 (${role})`;
  }
}

export function getAuthResultMessage(result: number, lockoutRemainS = 0): string {
  switch (result) {
    case ModbusAuthResult.IDLE:
      return '尚未认证';
    case ModbusAuthResult.OK:
      return '操作成功';
    case ModbusAuthResult.BAD_CREDENTIAL:
      return 'PIN 或恢复密钥不正确，请检查后重试';
    case ModbusAuthResult.NONCE_INVALID:
      return '随机码已过期或无效，请重新提交';
    case ModbusAuthResult.LOCKED_OUT:
      return lockoutRemainS > 0
        ? `连续输错次数过多，已锁定，请 ${lockoutRemainS} 秒后再试`
        : '连续输错次数过多，当前处于锁定冷却期';
    case ModbusAuthResult.ROLE_FORBIDDEN:
      return '当前通道或权限状态不允许该操作';
    case ModbusAuthResult.PIN_NOT_SET:
      return '设备尚未设置初始蓝牙 PIN，请先完成首次设置';
    case ModbusAuthResult.SETUP_EXPIRED:
      return '首次设 PIN 窗口已超时（上电 10 分钟），请重启充电桩或通过串口重置';
    case ModbusAuthResult.BAD_FORMAT:
      return '数据格式或完整性校验失败（PIN 须为 6 位纯数字）';
    case ModbusAuthResult.NO_RECOVERY_KEY:
      return '当前没有可用的恢复密钥';
    default:
      return `设备返回认证状态码 ${result}`;
  }
}

export function parseAuthStatusRegisters(regs: number[]): DeviceAuthStatus {
  if (regs.length < MODBUS_AUTH_REG_STATUS_LEN) {
    throw new Error(`认证状态区长度不足：期望 ${MODBUS_AUTH_REG_STATUS_LEN}，实际 ${regs.length}`);
  }
  const role = (regs[0] & 0xffff) as ModbusAuthRoleValue;
  const authResult = (regs[1] & 0xffff) as ModbusAuthResultValue;
  const flags = regs[2] & 0xffff;
  const sessionTtlS = regs[3] & 0xffff;
  const lockoutRemainS = regs[4] & 0xffff;
  const setupRemainS = regs[5] & 0xffff;
  const recoveryState = ((flags & AUTH_FLAG_REC_STATE_MASK) >>>
    AUTH_FLAG_REC_STATE_POS) as BleRecoveryStateValue;

  return {
    role,
    authResult,
    flags,
    pinConfigured: (flags & AUTH_FLAG_PIN_SET) !== 0,
    setupWindowOpen: (flags & AUTH_FLAG_SETUP_OPEN) !== 0,
    recoveryState,
    channelIsBle: (flags & AUTH_FLAG_CHANNEL_BLE) !== 0,
    lockedOut: (flags & AUTH_FLAG_LOCKED_OUT) !== 0,
    sessionTtlS,
    lockoutRemainS,
    setupRemainS,
  };
}

/** 计算登录摘要：HMAC-SHA256(secret, targetRole_u16_be || nonce[8])[0..7] */
export function computeLoginDigest(
  secretAscii: string,
  targetRole: number,
  nonce: Uint8Array
): Uint8Array {
  if (nonce.length !== 8) {
    throw new Error('Nonce 长度必须为 8 字节');
  }
  const msg = new Uint8Array(10);
  msg[0] = (targetRole >>> 8) & 0xff;
  msg[1] = targetRole & 0xff;
  msg.set(nonce, 2);
  return hmacSha256Bytes(asciiBytes(secretAscii), msg).slice(0, 8);
}

export function buildLoginRegisters(
  secretAscii: string,
  targetRole: number,
  nonce: Uint8Array
): number[] {
  const digest = computeLoginDigest(secretAscii, targetRole, nonce);
  return [targetRole & 0xffff, ...packBytesBeToRegs(digest)];
}

/** 构造首次设置 PIN（0x0360~0x0368, op_mode=1）寄存器数组 */
export function buildInitPinRegisters(pin: string, clientSalt?: Uint8Array): number[] {
  if (!isValidBlePin(pin)) {
    throw new Error('蓝牙管理 PIN 必须为 6 位纯数字');
  }
  const salt = clientSalt ? new Uint8Array(clientSalt) : randomBytes(4);
  if (salt.length !== 4) {
    throw new Error('clientSalt 必须为 4 字节');
  }
  const plain = new Uint8Array(8);
  plain.set(asciiBytes(pin), 0);
  const tag = sha256BytesFallback(concatBytes(asciiBytes('PININIT'), salt, plain)).slice(0, 4);
  return [
    MODBUS_AUTH_PIN_OP_INIT,
    ...packBytesBeToRegs(salt),
    ...packBytesBeToRegs(plain),
    ...packBytesBeToRegs(tag),
  ];
}

/** 构造已认证加密修改 PIN（0x0360~0x0368, op_mode=2）寄存器数组 */
export function buildChangePinRegisters(
  newPin: string,
  sessionSecretAscii: string,
  sessionNonce: Uint8Array,
  clientSalt?: Uint8Array
): number[] {
  if (!isValidBlePin(newPin)) {
    throw new Error('新 PIN 必须为 6 位纯数字');
  }
  if (sessionNonce.length !== 8) {
    throw new Error('会话 Nonce 无效，请重新认证');
  }
  const salt = clientSalt ? new Uint8Array(clientSalt) : randomBytes(4);
  if (salt.length !== 4) {
    throw new Error('clientSalt 必须为 4 字节');
  }
  const secretBytes = asciiBytes(sessionSecretAscii);
  const plain = new Uint8Array(8);
  plain.set(asciiBytes(newPin), 0);

  const mask = hmacSha256Bytes(
    secretBytes,
    concatBytes(asciiBytes('PINENC'), sessionNonce, salt)
  ).slice(0, 8);
  const cipher = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    cipher[i] = plain[i] ^ mask[i];
  }
  const tag = hmacSha256Bytes(
    secretBytes,
    concatBytes(asciiBytes('PINTAG'), sessionNonce, salt, cipher)
  ).slice(0, 4);

  return [
    MODBUS_AUTH_PIN_OP_CHANGE,
    ...packBytesBeToRegs(salt),
    ...packBytesBeToRegs(cipher),
    ...packBytesBeToRegs(tag),
  ];
}

/** 解密并校验 0x0350~0x035B（12 寄存器 = 24 字节）加密恢复密钥载荷 */
export function decryptRecoveryRegisters(
  regs: number[],
  sessionSecretAscii: string,
  sessionNonce: Uint8Array
): string {
  if (regs.length < MODBUS_AUTH_REG_REC_LEN) {
    throw new Error(`恢复密钥响应长度不足：期望 ${MODBUS_AUTH_REG_REC_LEN}，实际 ${regs.length}`);
  }
  if (sessionNonce.length !== 8) {
    throw new Error('会话 Nonce 无效，请重新登录');
  }
  const raw = unpackRegsBeToBytes(regs.slice(0, MODBUS_AUTH_REG_REC_LEN));
  const salt = raw.slice(0, 4);
  const cipher = raw.slice(4, 20);
  const recvTag = raw.slice(20, 24);
  const secretBytes = asciiBytes(sessionSecretAscii);

  const expectedTag = hmacSha256Bytes(
    secretBytes,
    concatBytes(asciiBytes('RECTAG'), sessionNonce, salt, cipher)
  ).slice(0, 4);
  if (!constantTimeBytesEqual(expectedTag, recvTag)) {
    throw new Error('恢复密钥完整性校验 (MAC) 失败，数据可能被篡改或会话已过期');
  }

  const mask = hmacSha256Bytes(
    secretBytes,
    concatBytes(asciiBytes('RECENC'), sessionNonce, salt)
  ).slice(0, 16);
  const plain = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    plain[i] = cipher[i] ^ mask[i];
  }

  const key = new TextDecoder().decode(plain);
  if (!isValidRecoveryKey(key)) {
    throw new Error('解密后的恢复密钥格式异常');
  }
  return key;
}

/** 构造模拟设备/测试用加密恢复密钥寄存器数组（与固件 modbus_auth_get_recovery_block 一致） */
export function encryptRecoveryRegisters(
  recoveryKey: string,
  sessionSecretAscii: string,
  sessionNonce: Uint8Array,
  saltInput?: Uint8Array
): number[] {
  const normalized = normalizeRecoveryKey(recoveryKey);
  if (!isValidRecoveryKey(normalized)) {
    throw new Error('恢复密钥格式非法');
  }
  const salt = saltInput ? new Uint8Array(saltInput) : randomBytes(4);
  const secretBytes = asciiBytes(sessionSecretAscii);
  const plain = asciiBytes(normalized);

  const mask = hmacSha256Bytes(
    secretBytes,
    concatBytes(asciiBytes('RECENC'), sessionNonce, salt)
  ).slice(0, 16);
  const cipher = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    cipher[i] = plain[i] ^ mask[i];
  }
  const tag = hmacSha256Bytes(
    secretBytes,
    concatBytes(asciiBytes('RECTAG'), sessionNonce, salt, cipher)
  ).slice(0, 4);

  return packBytesBeToRegs(concatBytes(salt, cipher, tag));
}

export async function readDeviceAuthStatus(
  io: ModbusAuthIo,
  slave: number
): Promise<DeviceAuthStatus> {
  const resp = await io.readRegisters(
    slave,
    3,
    MODBUS_AUTH_REG_STATUS_START,
    MODBUS_AUTH_REG_STATUS_LEN,
    '读设备认证状态 (0x0340×6)'
  );
  if (!resp.ok || !resp.registers) {
    throw new Error(resp.exceptionMessage ?? '读取设备认证状态失败');
  }
  return parseAuthStatusRegisters(resp.registers);
}

export async function fetchDeviceNonce(io: ModbusAuthIo, slave: number): Promise<Uint8Array> {
  const resp = await io.readRegisters(
    slave,
    3,
    MODBUS_AUTH_REG_NONCE_START,
    MODBUS_AUTH_REG_NONCE_LEN,
    '读认证随机码 Nonce (0x0346×4)'
  );
  if (!resp.ok || !resp.registers || resp.registers.length < 4) {
    throw new Error(resp.exceptionMessage ?? '读取认证随机码失败');
  }
  return unpackRegsBeToBytes(resp.registers.slice(0, 4));
}

async function performChallengeLogin(
  io: ModbusAuthIo,
  slave: number,
  targetRole: ModbusAuthRoleValue,
  secretAscii: string,
  label: string
): Promise<DeviceAuthSession> {
  const nonce = await fetchDeviceNonce(io, slave);
  const regs = buildLoginRegisters(secretAscii, targetRole, nonce);
  let writeOk = true;
  let writeErrMsg: string | null = null;
  try {
    const resp = await io.writeMultiple(
      slave,
      MODBUS_AUTH_REG_LOGIN_START,
      regs,
      `${label} (0x034A×5)`
    );
    if (!resp.ok) {
      writeOk = false;
      writeErrMsg = resp.exceptionMessage ?? null;
    }
  } catch (err) {
    writeOk = false;
    writeErrMsg = err instanceof Error ? err.message : String(err);
  }

  const status = await readDeviceAuthStatus(io, slave);
  if (!writeOk || status.role !== targetRole) {
    const detail =
      status.authResult !== ModbusAuthResult.IDLE && status.authResult !== ModbusAuthResult.OK
        ? getAuthResultMessage(status.authResult, status.lockoutRemainS)
        : writeErrMsg ?? getAuthResultMessage(status.authResult, status.lockoutRemainS);
    throw new Error(detail);
  }
  return {
    status,
    sessionSecret: secretAscii,
    sessionNonce: nonce,
  };
}

export async function loginWithUserPin(
  io: ModbusAuthIo,
  slave: number,
  pin: string
): Promise<DeviceAuthSession> {
  if (!isValidBlePin(pin)) {
    throw new Error('请输入 6 位纯数字 PIN');
  }
  return performChallengeLogin(io, slave, ModbusAuthRole.L1_USER, pin, 'L1 用户认证');
}

export async function loginWithRecoveryKey(
  io: ModbusAuthIo,
  slave: number,
  rawRecoveryKey: string
): Promise<DeviceAuthSession> {
  const normalized = normalizeRecoveryKey(rawRecoveryKey);
  if (!isValidRecoveryKey(normalized)) {
    throw new Error('请输入 16 位有效恢复密钥（不含 0/O/1/I）');
  }
  return performChallengeLogin(io, slave, ModbusAuthRole.L1_RECOVERY, normalized, '恢复密钥认证');
}

export async function logoutDeviceAuth(
  io: ModbusAuthIo,
  slave: number
): Promise<DeviceAuthStatus> {
  const resp = await io.writeSingle(
    slave,
    6,
    MODBUS_AUTH_REG_LOGIN_START,
    ModbusAuthRole.L0,
    '退出设备认证 (0x034A=0)'
  );
  if (!resp.ok) {
    throw new Error(resp.exceptionMessage ?? '退出认证失败');
  }
  return readDeviceAuthStatus(io, slave);
}

/** 首次激活：写入初始 6 位 PIN，随后自动走 L1 挑战-应答完成登录并触发恢复密钥生成 */
export async function setupInitialPinAndLogin(
  io: ModbusAuthIo,
  slave: number,
  pin: string
): Promise<DeviceAuthSession> {
  const regs = buildInitPinRegisters(pin);
  let writeOk = true;
  let writeErrMsg: string | null = null;
  try {
    const resp = await io.writeMultiple(
      slave,
      MODBUS_AUTH_REG_PIN_START,
      regs,
      '首次设置蓝牙管理 PIN (0x0360×9)'
    );
    if (!resp.ok) {
      writeOk = false;
      writeErrMsg = resp.exceptionMessage ?? null;
    }
  } catch (err) {
    writeOk = false;
    writeErrMsg = err instanceof Error ? err.message : String(err);
  }

  if (!writeOk) {
    try {
      const st = await readDeviceAuthStatus(io, slave);
      if (st.authResult !== ModbusAuthResult.IDLE && st.authResult !== ModbusAuthResult.OK) {
        throw new Error(getAuthResultMessage(st.authResult, st.lockoutRemainS));
      }
    } catch (inner) {
      if (inner instanceof Error && inner.message && !inner.message.includes('读取设备认证状态失败')) {
        throw inner;
      }
    }
    throw new Error(writeErrMsg ?? '首次设置 PIN 失败');
  }
  return loginWithUserPin(io, slave, pin);
}

export async function readEncryptedRecoveryKey(
  io: ModbusAuthIo,
  slave: number,
  sessionSecret: string,
  sessionNonce: Uint8Array
): Promise<string> {
  const resp = await io.readRegisters(
    slave,
    3,
    MODBUS_AUTH_REG_REC_START,
    MODBUS_AUTH_REG_REC_LEN,
    '加密读取恢复密钥 (0x0350×12)'
  );
  if (!resp.ok || !resp.registers) {
    throw new Error(resp.exceptionMessage ?? '读取恢复密钥失败（需 L1 登录且处于待保存状态）');
  }
  return decryptRecoveryRegisters(resp.registers, sessionSecret, sessionNonce);
}

export async function confirmRecoveryKeySaved(
  io: ModbusAuthIo,
  slave: number
): Promise<DeviceAuthStatus> {
  const resp = await io.writeSingle(
    slave,
    6,
    MODBUS_AUTH_REG_CMD,
    MODBUS_AUTH_CMD_CONFIRM_RECOVERY,
    '确认已保存恢复密钥 (0x034F=1)'
  );
  if (!resp.ok) {
    throw new Error(resp.exceptionMessage ?? '确认恢复密钥失败');
  }
  return readDeviceAuthStatus(io, slave);
}

export async function regenerateRecoveryKey(
  io: ModbusAuthIo,
  slave: number,
  sessionSecret: string,
  sessionNonce: Uint8Array
): Promise<{ recoveryKey: string; status: DeviceAuthStatus }> {
  const resp = await io.writeSingle(
    slave,
    6,
    MODBUS_AUTH_REG_CMD,
    MODBUS_AUTH_CMD_REGEN_RECOVERY,
    '重新生成恢复密钥 (0x034F=2)'
  );
  if (!resp.ok) {
    throw new Error(resp.exceptionMessage ?? '重新生成恢复密钥失败');
  }
  const recoveryKey = await readEncryptedRecoveryKey(io, slave, sessionSecret, sessionNonce);
  const status = await readDeviceAuthStatus(io, slave);
  return { recoveryKey, status };
}

export async function changePinAuthenticated(
  io: ModbusAuthIo,
  slave: number,
  newPin: string,
  sessionSecret: string,
  sessionNonce: Uint8Array
): Promise<DeviceAuthStatus> {
  const regs = buildChangePinRegisters(newPin, sessionSecret, sessionNonce);
  let writeOk = true;
  let writeErrMsg: string | null = null;
  try {
    const resp = await io.writeMultiple(
      slave,
      MODBUS_AUTH_REG_PIN_START,
      regs,
      '加密修改蓝牙管理 PIN (0x0360×9)'
    );
    if (!resp.ok) {
      writeOk = false;
      writeErrMsg = resp.exceptionMessage ?? null;
    }
  } catch (err) {
    writeOk = false;
    writeErrMsg = err instanceof Error ? err.message : String(err);
  }
  const status = await readDeviceAuthStatus(io, slave);
  if (!writeOk) {
    const detail =
      status.authResult !== ModbusAuthResult.IDLE && status.authResult !== ModbusAuthResult.OK
        ? getAuthResultMessage(status.authResult, status.lockoutRemainS)
        : writeErrMsg ?? getAuthResultMessage(status.authResult, status.lockoutRemainS);
    throw new Error(detail);
  }
  return status;
}

export function generateMockRecoveryKey(): string {
  const rnd = randomBytes(BLE_RECOVERY_LENGTH);
  let out = '';
  for (let i = 0; i < BLE_RECOVERY_LENGTH; i++) {
    out += BLE_RECOVERY_ALPHABET[rnd[i] & 0x1f];
  }
  return out;
}
