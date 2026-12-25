import { describe, expect, it } from 'vitest';
import { getDefaultProtocolConfig, mergeDefaultQuickMeta } from '../config/defaultConfig';
import { validateProtocolConfig } from '../config/schemaValidator';
import type { ModbusFunctionCode } from '../types/protocol';
import {
  BleRecoveryState,
  MODBUS_AUTH_CMD_UART_RESET_AUTH,
  MODBUS_AUTH_REG_CMD,
  ModbusAuthResult,
  ModbusAuthRole,
  buildChangePinRegisters,
  buildInitPinRegisters,
  buildLoginRegisters,
  changePinAuthenticated,
  computeLoginDigest,
  confirmRecoveryKeySaved,
  decryptRecoveryRegisters,
  encryptRecoveryRegisters,
  fetchDeviceNonce,
  formatRecoveryKey,
  isValidBlePin,
  isValidRecoveryKey,
  loginWithRecoveryKey,
  loginWithUserPin,
  logoutDeviceAuth,
  normalizeRecoveryKey,
  readDeviceAuthStatus,
  readEncryptedRecoveryKey,
  regenerateRecoveryKey,
  setupInitialPinAndLogin,
  unpackRegsBeToBytes,
  type ModbusAuthIo,
} from './modbusAuth';
import { MockModbusAuthSlave, type MockChannelSource } from './mockModbusAuth';
import type { ParsedModbusResponse } from './modbusRtu';

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
}

function createHarness(slave: MockModbusAuthSlave, src: MockChannelSource, connIdx = 0): ModbusAuthIo {
  const seamlessRegs = new Map<number, number>([
    [0x0320, 0],
    [0x0321, 0],
    [0x0322, 0],
    [0x0323, 1],
    [0x0324, 3],
    [0x0325, 1],
  ]);

  const makeEx = (s: number, func: number, code: number): ParsedModbusResponse => ({
    ok: false,
    slave: s,
    func,
    isException: true,
    exceptionCode: code,
    exceptionMessage: `异常 0x${code.toString(16).padStart(2, '0').toUpperCase()}`,
    raw: new Uint8Array([s, func | 0x80, code]),
  });

  return {
    async readRegisters(
      s: number,
      func: ModbusFunctionCode,
      startAddress: number,
      quantity: number
    ): Promise<ParsedModbusResponse> {
      const denied = slave.checkAccess(src, connIdx, func, startAddress, quantity);
      if (denied !== undefined) throw new Error(makeEx(s, func, denied).exceptionMessage);
      const auth = slave.handleRead(src, connIdx, startAddress, quantity);
      if (auth.handled) {
        if (auth.exceptionCode !== undefined) {
          throw new Error(makeEx(s, func, auth.exceptionCode).exceptionMessage);
        }
        return { ok: true, slave: s, func, isException: false, registers: auth.regs ?? [], raw: new Uint8Array() };
      }
      const regs: number[] = [];
      for (let i = 0; i < quantity; i++) {
        regs.push(seamlessRegs.get(startAddress + i) ?? 0);
      }
      return { ok: true, slave: s, func, isException: false, registers: regs, raw: new Uint8Array() };
    },
    async writeSingle(
      s: number,
      func: ModbusFunctionCode,
      address: number,
      value: number
    ): Promise<ParsedModbusResponse> {
      const denied = slave.checkAccess(src, connIdx, func, address, 1);
      if (denied !== undefined) throw new Error(makeEx(s, func, denied).exceptionMessage);
      const auth = slave.handleWrite(src, connIdx, address, [value]);
      if (auth.handled) {
        if (auth.exceptionCode !== undefined) {
          throw new Error(makeEx(s, func, auth.exceptionCode).exceptionMessage);
        }
        return { ok: true, slave: s, func, isException: false, raw: new Uint8Array() };
      }
      seamlessRegs.set(address, value);
      return { ok: true, slave: s, func, isException: false, raw: new Uint8Array() };
    },
    async writeMultiple(
      s: number,
      startAddress: number,
      regs: number[]
    ): Promise<ParsedModbusResponse> {
      const denied = slave.checkAccess(src, connIdx, 16, startAddress, regs.length);
      if (denied !== undefined) throw new Error(makeEx(s, 16, denied).exceptionMessage);
      const auth = slave.handleWrite(src, connIdx, startAddress, regs);
      if (auth.handled) {
        if (auth.exceptionCode !== undefined) {
          throw new Error(makeEx(s, 16, auth.exceptionCode).exceptionMessage);
        }
        return { ok: true, slave: s, func: 16, isException: false, raw: new Uint8Array() };
      }
      regs.forEach((v, i) => seamlessRegs.set(startAddress + i, v));
      return { ok: true, slave: s, func: 16, isException: false, raw: new Uint8Array() };
    },
  };
}

describe('modbusAuth: 固件 C (infra_sha256.c) 跨端加密向量逐字节对齐', () => {
  it('L1 / L1_RECOVERY 登录摘要与固件一致', () => {
    const nonce1 = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
    expect(toHex(computeLoginDigest('123456', ModbusAuthRole.L1_USER, nonce1))).toBe('FE9CB6654F7D4621');

    const nonce2 = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
    expect(toHex(computeLoginDigest('A3K9M7P2X4Q8W5N6', ModbusAuthRole.L1_RECOVERY, nonce2))).toBe(
      '722014D99F68B82F'
    );
  });

  it('首次设 PIN 校验标签、加密恢复密钥与加密改密向量与固件一致', () => {
    const salt3 = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    const initRegs = buildInitPinRegisters('123456', salt3);
    expect(initRegs).toHaveLength(9);
    expect(initRegs[0]).toBe(1);
    expect(toHex(unpackRegsBeToBytes(initRegs.slice(7, 9)))).toBe('4CE587D6');

    const nonce1 = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
    const salt4 = new Uint8Array([0xfe, 0xed, 0xfa, 0xce]);
    const encRecRegs = encryptRecoveryRegisters('A3K9M7P2X4Q8W5N6', '123456', nonce1, salt4);
    expect(encRecRegs).toHaveLength(12);
    expect(toHex(unpackRegsBeToBytes(encRecRegs.slice(2, 10)))).toBe('FE0ACE7585365A793D32FE0F0E72B76A');
    expect(toHex(unpackRegsBeToBytes(encRecRegs.slice(10, 12)))).toBe('F5D98FD9');
    expect(decryptRecoveryRegisters(encRecRegs, '123456', nonce1)).toBe('A3K9M7P2X4Q8W5N6');

    // 篡改密文任一 bit 必须触发 MAC 失败
    const tampered = [...encRecRegs];
    tampered[3] ^= 0x0001;
    expect(() => decryptRecoveryRegisters(tampered, '123456', nonce1)).toThrow(/MAC/);

    const nonce2 = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
    const salt5 = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const chgRegs = buildChangePinRegisters('654321', 'A3K9M7P2X4Q8W5N6', nonce2, salt5);
    expect(chgRegs).toHaveLength(9);
    expect(chgRegs[0]).toBe(2);
    expect(toHex(unpackRegsBeToBytes(chgRegs.slice(3, 7)))).toBe('6068F65376A89CF8');
    expect(toHex(unpackRegsBeToBytes(chgRegs.slice(7, 9)))).toBe('6045FE0C');
  });

  it('PIN 与恢复密钥格式校验及标准化', () => {
    expect(isValidBlePin('000000')).toBe(true);
    expect(isValidBlePin('12345')).toBe(false);
    expect(isValidBlePin('12345a')).toBe(false);
    expect(normalizeRecoveryKey('a3k9-m7p2 x4q8-w5n6')).toBe('A3K9M7P2X4Q8W5N6');
    expect(formatRecoveryKey('A3K9M7P2X4Q8W5N6')).toBe('A3K9-M7P2-X4Q8-W5N6');
    expect(isValidRecoveryKey('A3K9-M7P2-X4Q8-W5N6')).toBe(true);
    expect(isValidRecoveryKey('O0I1-M7P2-X4Q8-W5N6')).toBe(false);
  });
});

describe('modbusAuth: BLE 通道隔离、600s 首次激活、恢复密钥闭环与防爆破', () => {
  it('BLE 通道硬隔离非无感地址，L0 可读无感蓝牙但禁止写入，L1 认证后可写入且多连接隔离', async () => {
    let now = 1_000_000;
    const slave = new MockModbusAuthSlave(() => now);
    const ble0 = createHarness(slave, 'ble', 0);
    const ble1 = createHarness(slave, 'ble', 1);

    // 1. BLE 访问非无感/非认证地址一律拒绝 (0x02)
    await expect(ble0.readRegisters(1, 3, 0x000a, 16)).rejects.toThrow(/0x02/);
    await expect(ble0.writeSingle(1, 6, 0x005b, 1)).rejects.toThrow(/0x02/);
    await expect(ble0.writeSingle(1, 6, 0x0067, 0xff00)).rejects.toThrow(/0x02/);

    // 2. BLE L0 允许只读无感蓝牙状态，但禁止写入 (0x04)
    const roRes = await ble0.readRegisters(1, 3, 0x0320, 6);
    expect(roRes.ok).toBe(true);
    await expect(ble0.writeSingle(1, 6, 0x0320, 1)).rejects.toThrow(/0x04/);
    await expect(ble0.writeSingle(1, 6, 0x0321, 60)).rejects.toThrow(/0x04/);
    await expect(ble0.writeSingle(1, 6, 0x0322, 0xff00)).rejects.toThrow(/0x04/);

    // 3. 首次激活设置 PIN -> 自动 L1 登录 -> 生成并加密读出恢复密钥 -> 确认保存
    const initStatus = await readDeviceAuthStatus(ble0, 1);
    expect(initStatus.pinConfigured).toBe(false);
    expect(initStatus.setupWindowOpen).toBe(true);
    expect(initStatus.setupRemainS).toBe(600);

    const session = await setupInitialPinAndLogin(ble0, 1, '246810');
    expect(session.status.role).toBe(ModbusAuthRole.L1_USER);
    expect(session.status.pinConfigured).toBe(true);
    expect(session.status.recoveryState).toBe(BleRecoveryState.PENDING_SAVE);

    const recKey = await readEncryptedRecoveryKey(ble0, 1, session.sessionSecret, session.sessionNonce);
    expect(isValidRecoveryKey(recKey)).toBe(true);

    const afterConfirm = await confirmRecoveryKeySaved(ble0, 1);
    expect(afterConfirm.recoveryState).toBe(BleRecoveryState.CONFIRMED);
    // 确认保存后禁止再次明文/密文回读 0x0350
    await expect(
      readEncryptedRecoveryKey(ble0, 1, session.sessionSecret, session.sessionNonce)
    ).rejects.toThrow(/0x04/);

    // 4. L1 认证后允许写无感蓝牙，但另一路 BLE 连接 (conn_idx=1) 仍被隔离在 L0
    await expect(ble0.writeSingle(1, 6, 0x0320, 1)).resolves.toMatchObject({ ok: true });
    await expect(ble1.writeSingle(1, 6, 0x0320, 0)).rejects.toThrow(/0x04/);

    // 5. BLE 断连立即清空 conn_idx=0 权限
    slave.onBleDisconnect(0);
    await expect(ble0.writeSingle(1, 6, 0x0320, 0)).rejects.toThrow(/0x04/);
  });

  it('首次激活超过 600s 自动关闭；串口重置 (0x034F=0xFF00) 兜底重启 600s 窗口且 BLE 禁止触发', async () => {
    let now = 5_000_000;
    const slave = new MockModbusAuthSlave(() => now);
    const ble = createHarness(slave, 'ble', 0);
    const uart = createHarness(slave, 'serial', 0);

    // 推进 601 秒 -> 首次设 PIN 超时拒绝
    now += 601_000;
    const expiredStatus = await readDeviceAuthStatus(ble, 1);
    expect(expiredStatus.setupWindowOpen).toBe(false);
    expect(expiredStatus.setupRemainS).toBe(0);
    await expect(setupInitialPinAndLogin(ble, 1, '112233')).rejects.toThrow(/超时/);

    // BLE 禁止执行 0x034F=0xFF00
    await expect(ble.writeSingle(1, 6, MODBUS_AUTH_REG_CMD, MODBUS_AUTH_CMD_UART_RESET_AUTH)).rejects.toThrow(
      /0x04/
    );

    // UART 执行 0x034F=0xFF00 重启 600s 窗口，随后 BLE 可重新首次设密
    await expect(uart.writeSingle(1, 6, MODBUS_AUTH_REG_CMD, MODBUS_AUTH_CMD_UART_RESET_AUTH)).resolves.toMatchObject({
      ok: true,
    });
    const reopened = await readDeviceAuthStatus(ble, 1);
    expect(reopened.setupWindowOpen).toBe(true);
    expect(reopened.setupRemainS).toBe(600);
    const session = await setupInitialPinAndLogin(ble, 1, '112233');
    expect(session.status.role).toBe(ModbusAuthRole.L1_USER);
  });

  it('恢复密钥闭环：恢复登录仅允许改 PIN，改完立刻清除旧恢复密钥并降回 L0，用新 PIN 登录后生成新恢复密钥', async () => {
    let now = 10_000_000;
    const slave = new MockModbusAuthSlave(() => now);
    const ble = createHarness(slave, 'ble', 0);

    const s1 = await setupInitialPinAndLogin(ble, 1, '135790');
    const oldRecKey = await readEncryptedRecoveryKey(ble, 1, s1.sessionSecret, s1.sessionNonce);
    await confirmRecoveryKeySaved(ble, 1);
    await logoutDeviceAuth(ble, 1);

    // 用恢复密钥登录 -> 进入 L1_RECOVERY
    const recSession = await loginWithRecoveryKey(ble, 1, formatRecoveryKey(oldRecKey));
    expect(recSession.status.role).toBe(ModbusAuthRole.L1_RECOVERY);

    // 恢复模式禁止直接操作无感蓝牙写入
    await expect(ble.writeSingle(1, 6, 0x0320, 1)).rejects.toThrow(/0x04/);

    // 加密修改为新 PIN -> 旧恢复密钥立即清空 (NONE) 且会话降回 L0
    const afterReset = await changePinAuthenticated(
      ble,
      1,
      '987654',
      recSession.sessionSecret,
      recSession.sessionNonce
    );
    expect(afterReset.role).toBe(ModbusAuthRole.L0);
    expect(afterReset.recoveryState).toBe(BleRecoveryState.NONE);

    // 旧恢复密钥和旧 PIN 均失效
    await expect(loginWithRecoveryKey(ble, 1, oldRecKey)).rejects.toThrow(/恢复密钥/);
    await expect(loginWithUserPin(ble, 1, '135790')).rejects.toThrow(/不正确/);

    // 用新 PIN 登录 -> 自动生成全新恢复密钥并置 PENDING_SAVE
    const s2 = await loginWithUserPin(ble, 1, '987654');
    expect(s2.status.role).toBe(ModbusAuthRole.L1_USER);
    expect(s2.status.recoveryState).toBe(BleRecoveryState.PENDING_SAVE);
    const newRecKey = await readEncryptedRecoveryKey(ble, 1, s2.sessionSecret, s2.sessionNonce);
    expect(isValidRecoveryKey(newRecKey)).toBe(true);

    // L1 主动重新生成恢复密钥
    const regen = await regenerateRecoveryKey(ble, 1, s2.sessionSecret, s2.sessionNonce);
    expect(isValidRecoveryKey(regen.recoveryKey)).toBe(true);
    expect(regen.status.recoveryState).toBe(BleRecoveryState.PENDING_SAVE);
  });

  it('防爆破锁定（错 5 次锁 60s，断开重连不清除）与 L2/L3 预留角色拒绝', async () => {
    let now = 20_000_000;
    const slave = new MockModbusAuthSlave(() => now);
    const ble = createHarness(slave, 'ble', 0);

    await setupInitialPinAndLogin(ble, 1, '556677');
    await logoutDeviceAuth(ble, 1);

    // L2 / L3 预留角色被拒绝
    const nonce = await fetchDeviceNonce(ble, 1);
    await expect(
      ble.writeMultiple(1, 0x034a, buildLoginRegisters('556677', ModbusAuthRole.L2_OM, nonce))
    ).rejects.toThrow();
    expect((await readDeviceAuthStatus(ble, 1)).authResult).toBe(ModbusAuthResult.ROLE_FORBIDDEN);

    // 连续输错 5 次 PIN（中途故意断开重连，不得清零失败计数）
    for (let i = 0; i < 4; i++) {
      await expect(loginWithUserPin(ble, 1, '000000')).rejects.toThrow(/不正确/);
      slave.onBleDisconnect(0);
    }
    await expect(loginWithUserPin(ble, 1, '000000')).rejects.toThrow(/锁定/);

    // 断开重连后依旧处于锁定态，即使输入正确 PIN 也会被拒
    slave.onBleDisconnect(0);
    await expect(loginWithUserPin(ble, 1, '556677')).rejects.toThrow(/锁定/);

    // 超过 60s 冷却后恢复正常登录
    now += 61_000;
    const okSession = await loginWithUserPin(ble, 1, '556677');
    expect(okSession.status.role).toBe(ModbusAuthRole.L1_USER);
  });
});

describe('协议点表与蓝牙视图通道过滤一致性', () => {
  it('默认点表通过 schema 校验，BLE 仅开放无感蓝牙与白名单卡区且不暴露串口重置指令', () => {
    const cfg = getDefaultProtocolConfig();
    const res = validateProtocolConfig(cfg);
    expect(res.valid).toBe(true);

    const bleRegs = cfg.registers.filter((r) => r.transports?.includes('ble'));
    expect(bleRegs.map((r) => r.address)).toEqual([
      0x0320, 0x0321, 0x0322, 0x0323, 0x0324, 0x0325,
      0x0328, 0x0329, 0x032a, 0x032b, 0x032c, 0x032d, 0x032e, 0x032f, 0x0330,
    ]);

    const resetReg = cfg.registers.find((r) => r.id === 'ble_auth_reset');
    expect(resetReg).toBeDefined();
    expect(resetReg?.address).toBe(0x034f);
    expect(resetReg?.transports).toEqual(['serial']);

    // 旧缓存迁移也能正确补齐 transports、card_whitelist 与 ble_auth_reset
    const legacy = structuredClone(cfg);
    legacy.groups = legacy.groups
      .filter((g) => g.id !== 'card_whitelist')
      .map((g) => {
        const copy = { ...g };
        delete copy.transports;
        return copy;
      });
    legacy.registers = legacy.registers
      .filter((r) => r.id !== 'ble_auth_reset' && r.group !== 'card_whitelist')
      .map((r) => {
        const copy = { ...r };
        delete copy.transports;
        return copy;
      });
    legacy.quickSections = legacy.quickSections?.filter((s) => s.id !== 'card_whitelist_card');
    const migrated = mergeDefaultQuickMeta(legacy);
    expect(migrated.registers.filter((r) => r.transports?.includes('ble')).map((r) => r.address)).toEqual([
      0x0320, 0x0321, 0x0322, 0x0323, 0x0324, 0x0325,
      0x0328, 0x0329, 0x032a, 0x032b, 0x032c, 0x032d, 0x032e, 0x032f, 0x0330,
    ]);
    expect(migrated.registers.some((r) => r.id === 'ble_auth_reset')).toBe(true);
    expect(migrated.groups.some((g) => g.id === 'card_whitelist')).toBe(true);
    expect(migrated.quickSections?.some((s) => s.id === 'card_whitelist_card')).toBe(true);
  });
});
