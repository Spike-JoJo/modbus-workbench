import { sha256BytesFallback } from './accessControl';
import {
  AUTH_FLAG_CHANNEL_BLE,
  AUTH_FLAG_LOCKED_OUT,
  AUTH_FLAG_PIN_SET,
  AUTH_FLAG_REC_STATE_POS,
  AUTH_FLAG_SETUP_OPEN,
  BleRecoveryState,
  MODBUS_AUTH_CMD_CONFIRM_RECOVERY,
  MODBUS_AUTH_CMD_REGEN_RECOVERY,
  MODBUS_AUTH_CMD_UART_RESET_AUTH,
  MODBUS_AUTH_PIN_OP_CHANGE,
  MODBUS_AUTH_PIN_OP_INIT,
  MODBUS_AUTH_REG_CMD,
  MODBUS_AUTH_REG_LOGIN_START,
  MODBUS_AUTH_REG_NONCE_START,
  MODBUS_AUTH_REG_PIN_START,
  MODBUS_AUTH_REG_REC_START,
  MODBUS_AUTH_REG_STATUS_START,
  ModbusAuthResult,
  ModbusAuthRole,
  asciiBytes,
  computeLoginDigest,
  concatBytes,
  constantTimeBytesEqual,
  encryptRecoveryRegisters,
  generateMockRecoveryKey,
  hmacSha256Bytes,
  isValidBlePin,
  packBytesBeToRegs,
  randomBytes,
  unpackRegsBeToBytes,
  type BleRecoveryStateValue,
  type ModbusAuthResultValue,
  type ModbusAuthRoleValue,
} from './modbusAuth';

export type MockChannelSource = 'serial' | 'ble';

interface MockSlotSession {
  role: ModbusAuthRoleValue;
  lastResult: ModbusAuthResultValue;
  nonceValid: boolean;
  nonce: Uint8Array;
  nonceAtMs: number;
  sessionNonce: Uint8Array;
  sessionSecret: string;
  sessionActiveAtMs: number;
}

export interface MockAuthHandledResult {
  handled: boolean;
  exceptionCode?: number;
  regs?: number[];
}

const SETUP_WINDOW_MS = 600_000;
const NONCE_TTL_MS = 30_000;
const SESSION_TTL_MS = 300_000;
const LOCKOUT_MS = 60_000;
const MAX_FAILS = 5;

function makeEmptySlot(): MockSlotSession {
  return {
    role: ModbusAuthRole.L0,
    lastResult: ModbusAuthResult.IDLE,
    nonceValid: false,
    nonce: new Uint8Array(8),
    nonceAtMs: 0,
    sessionNonce: new Uint8Array(8),
    sessionSecret: '',
    sessionActiveAtMs: 0,
  };
}

/**
 * 与固件 App/aevac_core/modbus/modbus_auth.c 同构的本地仿真从站状态机：
 * 供 SerialModbusManager Mock 模式与 Vitest 单测复用。
 */
export class MockModbusAuthSlave {
  private pin: string | null = null;
  private recoveryKey: string | null = null;
  private recoveryState: BleRecoveryStateValue = BleRecoveryState.NONE;
  private setupStartMs: number;
  private readonly nowFn: () => number;

  private failCount: Record<MockChannelSource, number> = { serial: 0, ble: 0 };
  private lockStartMs: Record<MockChannelSource, number | null> = { serial: null, ble: null };
  private slots: Map<string, MockSlotSession> = new Map();

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
    this.setupStartMs = nowFn();
  }

  private slotKey(src: MockChannelSource, connIdx: number): string {
    return src === 'serial' ? 'serial' : `ble:${connIdx}`;
  }

  private getSlot(src: MockChannelSource, connIdx: number): MockSlotSession {
    const k = this.slotKey(src, connIdx);
    let slot = this.slots.get(k);
    if (!slot) {
      slot = makeEmptySlot();
      this.slots.set(k, slot);
    }
    this.refreshTimers(src, slot);
    return slot;
  }

  private remainingSec(startMs: number, durMs: number): number {
    const elapsed = this.nowFn() - startMs;
    if (elapsed >= durMs) return 0;
    return Math.ceil((durMs - elapsed) / 1000);
  }

  private lockoutRemainS(src: MockChannelSource): number {
    const start = this.lockStartMs[src];
    if (start === null) return 0;
    const rem = this.remainingSec(start, LOCKOUT_MS);
    if (rem === 0) {
      this.lockStartMs[src] = null;
      this.failCount[src] = 0;
    }
    return rem;
  }

  private setupRemainS(): number {
    if (this.pin !== null) return 0;
    return this.remainingSec(this.setupStartMs, SETUP_WINDOW_MS);
  }

  private refreshTimers(src: MockChannelSource, slot: MockSlotSession): void {
    if (slot.nonceValid && this.remainingSec(slot.nonceAtMs, NONCE_TTL_MS) === 0) {
      slot.nonceValid = false;
      slot.nonce.fill(0);
    }
    if (slot.role !== ModbusAuthRole.L0 && this.remainingSec(slot.sessionActiveAtMs, SESSION_TTL_MS) === 0) {
      this.clearSlot(slot, true);
    }
    void this.lockoutRemainS(src);
  }

  private clearSlot(slot: MockSlotSession, resetResult: boolean): void {
    const prevRes = slot.lastResult;
    slot.role = ModbusAuthRole.L0;
    slot.lastResult = resetResult ? ModbusAuthResult.IDLE : prevRes;
    slot.nonceValid = false;
    slot.nonce.fill(0);
    slot.nonceAtMs = 0;
    slot.sessionNonce.fill(0);
    slot.sessionSecret = '';
    slot.sessionActiveAtMs = 0;
  }

  private dropAllSessions(): void {
    for (const slot of this.slots.values()) {
      this.clearSlot(slot, true);
    }
  }

  onBleDisconnect(connIdx = 0): void {
    const slot = this.slots.get(this.slotKey('ble', connIdx));
    if (slot) this.clearSlot(slot, true);
  }

  onFactoryReset(): void {
    this.pin = null;
    this.recoveryKey = null;
    this.recoveryState = BleRecoveryState.NONE;
    this.dropAllSessions();
    this.failCount.ble = 0;
    this.failCount.serial = 0;
    this.lockStartMs.ble = null;
    this.lockStartMs.serial = null;
    this.setupStartMs = this.nowFn();
  }

  private recordFailure(src: MockChannelSource): void {
    this.failCount[src] += 1;
    if (this.failCount[src] >= MAX_FAILS) {
      this.lockStartMs[src] = this.nowFn();
    }
  }

  private clearFailures(src: MockChannelSource): void {
    this.failCount[src] = 0;
    this.lockStartMs[src] = null;
  }

  /** 前置权限与通道白名单裁决（返回异常码表示拒绝，undefined 表示放行） */
  checkAccess(
    src: MockChannelSource,
    connIdx: number,
    func: number,
    addr: number,
    qty: number
  ): number | undefined {
    const slot = this.getSlot(src, connIdx);
    const isRead = func === 0x03;
    const isWrite = func === 0x06 || func === 0x10;
    if (!isRead && !isWrite) {
      return src === 'ble' ? 0x01 : undefined;
    }
    if (qty <= 0 || addr < 0 || addr + qty - 1 > 0xffff) {
      return 0x02;
    }
    const end = addr + qty - 1;
    const overlaps = (lo: number, hi: number) => addr <= hi && end >= lo;
    const inside = (lo: number, hi: number) => addr >= lo && end <= hi;

    if (isRead) {
      if (overlaps(MODBUS_AUTH_REG_NONCE_START, MODBUS_AUTH_REG_NONCE_START + 3)) {
        return addr === MODBUS_AUTH_REG_NONCE_START && qty === 4 ? undefined : 0x02;
      }
      if (overlaps(MODBUS_AUTH_REG_REC_START, MODBUS_AUTH_REG_REC_START + 11)) {
        if (addr !== MODBUS_AUTH_REG_REC_START || qty !== 12) return 0x02;
        if (slot.role !== ModbusAuthRole.L1_USER) return 0x04;
        if (this.recoveryState !== BleRecoveryState.PENDING_SAVE) {
          slot.lastResult = ModbusAuthResult.NO_RECOVERY_KEY;
          return 0x04;
        }
        slot.sessionActiveAtMs = this.nowFn();
        return undefined;
      }
      if (src === 'ble') {
        if (
          inside(0x0320, 0x0325) ||
          inside(0x0328, 0x032f) ||
          inside(MODBUS_AUTH_REG_STATUS_START, MODBUS_AUTH_REG_STATUS_START + 5)
        ) {
          if (slot.role !== ModbusAuthRole.L0) slot.sessionActiveAtMs = this.nowFn();
          return undefined;
        }
        if (inside(0x0380, 0x049f)) {
          if (slot.role !== ModbusAuthRole.L1_USER) return 0x04;
          slot.sessionActiveAtMs = this.nowFn();
          return undefined;
        }
        return 0x02;
      }
      return undefined;
    }

    if (overlaps(MODBUS_AUTH_REG_LOGIN_START, MODBUS_AUTH_REG_LOGIN_START + 4)) {
      const ok =
        addr === MODBUS_AUTH_REG_LOGIN_START && (qty === 5 || qty === 1);
      return ok ? undefined : 0x02;
    }
    if (overlaps(MODBUS_AUTH_REG_CMD, MODBUS_AUTH_REG_CMD)) {
      return addr === MODBUS_AUTH_REG_CMD && qty === 1 ? undefined : 0x02;
    }
    if (overlaps(MODBUS_AUTH_REG_PIN_START, MODBUS_AUTH_REG_PIN_START + 8)) {
      return addr === MODBUS_AUTH_REG_PIN_START && qty === 9 ? undefined : 0x02;
    }
    if (overlaps(0x0330, 0x0339)) {
      const ok = addr === 0x0330 && (qty === 1 || qty === 2 || qty === 10);
      if (!ok) return 0x02;
      if (src === 'ble') {
        if (slot.role !== ModbusAuthRole.L1_USER) return 0x04;
        slot.sessionActiveAtMs = this.nowFn();
      }
      return undefined;
    }
    if (overlaps(0x0380, 0x049f)) {
      return 0x02;
    }
    if (src === 'ble') {
      if (inside(0x0320, 0x0325) || inside(0x0328, 0x032f)) {
        if (slot.role !== ModbusAuthRole.L1_USER) return 0x04;
        slot.sessionActiveAtMs = this.nowFn();
        return undefined;
      }
      return 0x02;
    }
    return undefined;
  }

  handleRead(
    src: MockChannelSource,
    connIdx: number,
    addr: number,
    qty: number
  ): MockAuthHandledResult {
    const end = addr + qty - 1;
    const slot = this.getSlot(src, connIdx);

    if (addr >= MODBUS_AUTH_REG_STATUS_START && end <= MODBUS_AUTH_REG_STATUS_START + 5) {
      const setupRem = this.setupRemainS();
      const lockRem = this.lockoutRemainS(src);
      const ttlRem =
        slot.role !== ModbusAuthRole.L0 ? this.remainingSec(slot.sessionActiveAtMs, SESSION_TTL_MS) : 0;
      let flags = 0;
      if (this.pin !== null) flags |= AUTH_FLAG_PIN_SET;
      if (this.pin === null && setupRem > 0) flags |= AUTH_FLAG_SETUP_OPEN;
      flags |= (this.recoveryState & 0x3) << AUTH_FLAG_REC_STATE_POS;
      if (src === 'ble') flags |= AUTH_FLAG_CHANNEL_BLE;
      if (lockRem > 0) flags |= AUTH_FLAG_LOCKED_OUT;
      const full = [slot.role, slot.lastResult, flags, ttlRem, lockRem, setupRem];
      const off = addr - MODBUS_AUTH_REG_STATUS_START;
      return { handled: true, regs: full.slice(off, off + qty) };
    }

    if (addr === MODBUS_AUTH_REG_NONCE_START && qty === 4) {
      slot.nonce = randomBytes(8);
      slot.nonceAtMs = this.nowFn();
      slot.nonceValid = true;
      return { handled: true, regs: packBytesBeToRegs(slot.nonce) };
    }

    if (addr === MODBUS_AUTH_REG_REC_START && qty === 12) {
      if (
        slot.role !== ModbusAuthRole.L1_USER ||
        this.recoveryState !== BleRecoveryState.PENDING_SAVE ||
        !this.recoveryKey
      ) {
        return { handled: true, exceptionCode: 0x04 };
      }
      slot.sessionActiveAtMs = this.nowFn();
      return {
        handled: true,
        regs: encryptRecoveryRegisters(this.recoveryKey, slot.sessionSecret, slot.sessionNonce),
      };
    }

    return { handled: false };
  }

  handleWrite(
    src: MockChannelSource,
    connIdx: number,
    addr: number,
    regs: number[]
  ): MockAuthHandledResult {
    const slot = this.getSlot(src, connIdx);

    if (addr === MODBUS_AUTH_REG_LOGIN_START) {
      const targetRole = regs[0] & 0xffff;
      if (targetRole === ModbusAuthRole.L0) {
        this.clearSlot(slot, true);
        return { handled: true };
      }
      if (regs.length !== 5) {
        slot.lastResult = ModbusAuthResult.BAD_FORMAT;
        return { handled: true, exceptionCode: 0x03 };
      }

      const nonceOk = slot.nonceValid && this.remainingSec(slot.nonceAtMs, NONCE_TTL_MS) > 0;
      const nonceCopy = new Uint8Array(slot.nonce);
      slot.nonceValid = false;
      slot.nonce.fill(0);

      if (this.lockoutRemainS(src) > 0) {
        slot.lastResult = ModbusAuthResult.LOCKED_OUT;
        return { handled: true, exceptionCode: 0x04 };
      }
      if (targetRole === ModbusAuthRole.L2_OM || targetRole === ModbusAuthRole.L3_FACTORY) {
        slot.lastResult = ModbusAuthResult.ROLE_FORBIDDEN;
        return { handled: true, exceptionCode: 0x03 };
      }
      if (targetRole !== ModbusAuthRole.L1_USER && targetRole !== ModbusAuthRole.L1_RECOVERY) {
        slot.lastResult = ModbusAuthResult.BAD_FORMAT;
        return { handled: true, exceptionCode: 0x03 };
      }
      if (!nonceOk) {
        slot.lastResult = ModbusAuthResult.NONCE_INVALID;
        return { handled: true, exceptionCode: 0x03 };
      }

      let secret: string | null = null;
      if (targetRole === ModbusAuthRole.L1_USER) {
        if (!this.pin) {
          slot.lastResult = ModbusAuthResult.PIN_NOT_SET;
          return { handled: true, exceptionCode: 0x04 };
        }
        secret = this.pin;
      } else {
        if (!this.pin) {
          slot.lastResult = ModbusAuthResult.PIN_NOT_SET;
          return { handled: true, exceptionCode: 0x04 };
        }
        if (!this.recoveryKey || this.recoveryState === BleRecoveryState.NONE) {
          slot.lastResult = ModbusAuthResult.NO_RECOVERY_KEY;
          return { handled: true, exceptionCode: 0x04 };
        }
        secret = this.recoveryKey;
      }

      const expected = computeLoginDigest(secret, targetRole, nonceCopy);
      const received = unpackRegsBeToBytes(regs.slice(1, 5));
      if (!constantTimeBytesEqual(expected, received)) {
        this.recordFailure(src);
        slot.role = ModbusAuthRole.L0;
        slot.sessionSecret = '';
        slot.sessionNonce.fill(0);
        slot.lastResult =
          this.lockoutRemainS(src) > 0
            ? ModbusAuthResult.LOCKED_OUT
            : ModbusAuthResult.BAD_CREDENTIAL;
        return { handled: true, exceptionCode: 0x04 };
      }

      this.clearFailures(src);
      slot.role = targetRole as ModbusAuthRoleValue;
      slot.lastResult = ModbusAuthResult.OK;
      slot.sessionActiveAtMs = this.nowFn();
      slot.sessionNonce = nonceCopy;
      slot.sessionSecret = secret;

      if (targetRole === ModbusAuthRole.L1_USER && this.recoveryState === BleRecoveryState.NONE) {
        this.recoveryKey = generateMockRecoveryKey();
        this.recoveryState = BleRecoveryState.PENDING_SAVE;
      }
      return { handled: true };
    }

    if (addr === MODBUS_AUTH_REG_CMD && regs.length === 1) {
      const cmd = regs[0] & 0xffff;
      if (cmd === MODBUS_AUTH_CMD_CONFIRM_RECOVERY) {
        if (slot.role !== ModbusAuthRole.L1_USER) {
          slot.lastResult = ModbusAuthResult.ROLE_FORBIDDEN;
          return { handled: true, exceptionCode: 0x04 };
        }
        if (this.recoveryState !== BleRecoveryState.PENDING_SAVE) {
          slot.lastResult = ModbusAuthResult.NO_RECOVERY_KEY;
          return { handled: true, exceptionCode: 0x03 };
        }
        this.recoveryState = BleRecoveryState.CONFIRMED;
        slot.sessionActiveAtMs = this.nowFn();
        slot.lastResult = ModbusAuthResult.OK;
        return { handled: true };
      }
      if (cmd === MODBUS_AUTH_CMD_REGEN_RECOVERY) {
        if (slot.role !== ModbusAuthRole.L1_USER) {
          slot.lastResult = ModbusAuthResult.ROLE_FORBIDDEN;
          return { handled: true, exceptionCode: 0x04 };
        }
        this.recoveryKey = generateMockRecoveryKey();
        this.recoveryState = BleRecoveryState.PENDING_SAVE;
        slot.sessionActiveAtMs = this.nowFn();
        slot.lastResult = ModbusAuthResult.OK;
        return { handled: true };
      }
      if (cmd === MODBUS_AUTH_CMD_UART_RESET_AUTH) {
        if (src !== 'serial') {
          slot.lastResult = ModbusAuthResult.ROLE_FORBIDDEN;
          return { handled: true, exceptionCode: 0x04 };
        }
        this.onFactoryReset();
        this.getSlot('serial', 0).lastResult = ModbusAuthResult.OK;
        return { handled: true };
      }
      slot.lastResult = ModbusAuthResult.BAD_FORMAT;
      return { handled: true, exceptionCode: 0x03 };
    }

    if (addr === MODBUS_AUTH_REG_PIN_START && regs.length === 9) {
      const opMode = regs[0] & 0xffff;
      const clientSalt = unpackRegsBeToBytes(regs.slice(1, 3));
      const payload = unpackRegsBeToBytes(regs.slice(3, 7));
      const recvTag = unpackRegsBeToBytes(regs.slice(7, 9));
      let plain: Uint8Array;

      if (opMode === MODBUS_AUTH_PIN_OP_INIT) {
        if (src === 'ble') {
          if (this.pin !== null) {
            slot.lastResult = ModbusAuthResult.ROLE_FORBIDDEN;
            return { handled: true, exceptionCode: 0x04 };
          }
          if (this.setupRemainS() === 0) {
            slot.lastResult = ModbusAuthResult.SETUP_EXPIRED;
            return { handled: true, exceptionCode: 0x04 };
          }
        }
        const expectedTag = sha256BytesFallback(
          concatBytes(asciiBytes('PININIT'), clientSalt, payload)
        ).slice(0, 4);
        if (!constantTimeBytesEqual(expectedTag, recvTag)) {
          slot.lastResult = ModbusAuthResult.BAD_FORMAT;
          return { handled: true, exceptionCode: 0x03 };
        }
        plain = payload;
      } else if (opMode === MODBUS_AUTH_PIN_OP_CHANGE) {
        if (
          (slot.role !== ModbusAuthRole.L1_USER && slot.role !== ModbusAuthRole.L1_RECOVERY) ||
          !slot.sessionSecret
        ) {
          slot.lastResult = ModbusAuthResult.ROLE_FORBIDDEN;
          return { handled: true, exceptionCode: 0x04 };
        }
        const secretBytes = asciiBytes(slot.sessionSecret);
        const expectedTag = hmacSha256Bytes(
          secretBytes,
          concatBytes(asciiBytes('PINTAG'), slot.sessionNonce, clientSalt, payload)
        ).slice(0, 4);
        if (!constantTimeBytesEqual(expectedTag, recvTag)) {
          slot.lastResult = ModbusAuthResult.BAD_FORMAT;
          return { handled: true, exceptionCode: 0x03 };
        }
        const mask = hmacSha256Bytes(
          secretBytes,
          concatBytes(asciiBytes('PINENC'), slot.sessionNonce, clientSalt)
        ).slice(0, 8);
        plain = new Uint8Array(8);
        for (let i = 0; i < 8; i++) {
          plain[i] = payload[i] ^ mask[i];
        }
      } else {
        slot.lastResult = ModbusAuthResult.BAD_FORMAT;
        return { handled: true, exceptionCode: 0x03 };
      }

      const newPin = new TextDecoder().decode(plain.slice(0, 6));
      if (!isValidBlePin(newPin) || plain[6] !== 0 || plain[7] !== 0) {
        slot.lastResult = ModbusAuthResult.BAD_FORMAT;
        return { handled: true, exceptionCode: 0x03 };
      }

      const prevRole = slot.role;
      this.pin = newPin;
      if (opMode === MODBUS_AUTH_PIN_OP_INIT || prevRole === ModbusAuthRole.L1_RECOVERY) {
        this.recoveryKey = null;
        this.recoveryState = BleRecoveryState.NONE;
      }
      this.dropAllSessions();
      this.getSlot(src, connIdx).lastResult = ModbusAuthResult.OK;
      return { handled: true };
    }

    return { handled: false };
  }
}
