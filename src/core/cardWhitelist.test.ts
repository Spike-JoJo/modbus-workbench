import { describe, expect, it } from 'vitest';
import type { ModbusFunctionCode } from '../types/protocol';
import type { ParsedModbusResponse } from './modbusRtu';
import {
  CARD_WL_CMD_ADD,
  CARD_WL_MAX_PER_TYPE,
  CARD_WL_REG_CMD_START,
  CARD_WL_REG_SLOTS_START,
  CARD_WL_REG_STATUS_START,
  CardWhitelistResult,
  CardWhitelistType,
  bindWhitelistCard,
  clearAllWhitelistCards,
  deleteWhitelistCard,
  deleteWhitelistCardByIndex,
  encodeWhitelistCardCmdRegs,
  listWhitelistCards,
  parseWhitelistCardInput,
  readWhitelistStatus,
  setWhitelistBindWindow,
} from './cardWhitelist';
import {
  ModbusAuthRole,
  loginWithRecoveryKey,
  readEncryptedRecoveryKey,
  setupInitialPinAndLogin,
  type ModbusAuthIo,
} from './modbusAuth';
import { MockModbusAuthSlave, type MockChannelSource } from './mockModbusAuth';
import { MockCardWhitelistSlave } from './mockCardWhitelist';

function okResp(func: number, registers?: number[]): ParsedModbusResponse {
  return {
    ok: true,
    slave: 1,
    func,
    isException: false,
    registers,
    raw: new Uint8Array(),
  };
}

function makeCombinedIo(
  authSlave: MockModbusAuthSlave,
  wlSlave: MockCardWhitelistSlave,
  src: MockChannelSource,
  connIdx = 0
): ModbusAuthIo {
  const throwEx = (code: number): never => {
    throw new Error(`设备返回异常: 0x${code.toString(16).padStart(2, '0').toUpperCase()}`);
  };

  return {
    async readRegisters(
      _slave: number,
      func: ModbusFunctionCode,
      startAddress: number,
      quantity: number
    ): Promise<ParsedModbusResponse> {
      const denied = authSlave.checkAccess(src, connIdx, func, startAddress, quantity);
      if (denied !== undefined) throwEx(denied);
      const authRes = authSlave.handleRead(src, connIdx, startAddress, quantity);
      if (authRes.handled) {
        if (authRes.exceptionCode !== undefined) throwEx(authRes.exceptionCode);
        return okResp(func, authRes.regs ?? []);
      }
      const wlRes = wlSlave.handleRead(startAddress, quantity);
      if (wlRes.handled) {
        if (wlRes.exceptionCode !== undefined) throwEx(wlRes.exceptionCode);
        return okResp(func, wlRes.regs ?? []);
      }
      return okResp(func, new Array<number>(quantity).fill(0));
    },

    async writeSingle(
      _slave: number,
      func: ModbusFunctionCode,
      address: number,
      value: number
    ): Promise<ParsedModbusResponse> {
      const denied = authSlave.checkAccess(src, connIdx, func, address, 1);
      if (denied !== undefined) throwEx(denied);
      const authRes = authSlave.handleWrite(src, connIdx, address, [value]);
      if (authRes.handled) {
        if (authRes.exceptionCode !== undefined) throwEx(authRes.exceptionCode);
        return okResp(func);
      }
      const wlRes = wlSlave.handleWrite(address, [value]);
      if (wlRes.handled && wlRes.exceptionCode !== undefined) {
        throwEx(wlRes.exceptionCode);
      }
      return okResp(func);
    },

    async writeMultiple(
      _slave: number,
      startAddress: number,
      regs: number[]
    ): Promise<ParsedModbusResponse> {
      const denied = authSlave.checkAccess(src, connIdx, 0x10, startAddress, regs.length);
      if (denied !== undefined) throwEx(denied);
      const authRes = authSlave.handleWrite(src, connIdx, startAddress, regs);
      if (authRes.handled) {
        if (authRes.exceptionCode !== undefined) throwEx(authRes.exceptionCode);
        return okResp(16);
      }
      const wlRes = wlSlave.handleWrite(startAddress, regs);
      if (wlRes.handled && wlRes.exceptionCode !== undefined) {
        throwEx(wlRes.exceptionCode);
      }
      return okResp(16);
    },
  };
}

describe('白名单卡号输入解析与编码', () => {
  it('自动识别 4/7/10 字节物理 UID 与 16 位 61 开头逻辑卡号', () => {
    const uid4 = parseWhitelistCardInput('04:a1-b2 c3');
    expect(uid4.cardType).toBe(CardWhitelistType.UID);
    expect(uid4.dataLen).toBe(4);
    expect(uid4.displayId).toBe('04A1B2C3');
    expect(Array.from(uid4.rawBytes.slice(0, 6))).toEqual([0x04, 0xa1, 0xb2, 0xc3, 0, 0]);

    const uid7 = parseWhitelistCardInput('0x04112233445566');
    expect(uid7.cardType).toBe(CardWhitelistType.UID);
    expect(uid7.dataLen).toBe(7);
    expect(uid7.displayId).toBe('04112233445566');

    const uid10 = parseWhitelistCardInput('0102030405060708090A');
    expect(uid10.cardType).toBe(CardWhitelistType.UID);
    expect(uid10.dataLen).toBe(10);

    const logical = parseWhitelistCardInput('6100000000000001');
    expect(logical.cardType).toBe(CardWhitelistType.LOGICAL);
    expect(logical.dataLen).toBe(16);
    expect(logical.displayId).toBe('6100000000000001');

    const cmdRegs = encodeWhitelistCardCmdRegs(CARD_WL_CMD_ADD, uid4);
    expect(cmdRegs).toHaveLength(10);
    expect(cmdRegs[0]).toBe(CARD_WL_CMD_ADD);
    expect(cmdRegs[1]).toBe((CardWhitelistType.UID << 8) | 4);
    expect(cmdRegs[2]).toBe(0x04a1);
    expect(cmdRegs[3]).toBe(0xb2c3);
    expect(cmdRegs.slice(4)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('拒绝非法长度、全 0 UID、非 61 开头逻辑卡号及管理卡号', () => {
    expect(() => parseWhitelistCardInput('')).toThrow();
    expect(() => parseWhitelistCardInput('00000000')).toThrow(/全 0/);
    expect(() => parseWhitelistCardInput('010203')).toThrow();
    expect(() => parseWhitelistCardInput('6000000000000001')).toThrow();
    expect(() => parseWhitelistCardInput('6000000000000001', 'logical')).toThrow(/61/);
    expect(() => parseWhitelistCardInput('610000000000001', 'logical')).toThrow(/16 位/);
  });
});

describe('白名单卡 Modbus 串口完整操作（绑定 / 查询列表 / 指定删除 / 清空 / 刷卡窗口）', () => {
  it('支持绑定逻辑卡与 UID 卡、查个数与列卡号、判重、满表限制、指定删除与全部清空', async () => {
    let now = 1_700_000_000_000;
    const auth = new MockModbusAuthSlave(() => now);
    const wl = new MockCardWhitelistSlave({ nowFn: () => now });
    const uart = makeCombinedIo(auth, wl, 'serial', 0);

    const init = await listWhitelistCards(uart, 1);
    expect(init.status.totalCount).toBe(0);
    expect(init.status.maxPerType).toBe(CARD_WL_MAX_PER_TYPE);
    expect(init.entries).toEqual([]);

    // 1) 上位机绑定 1 张逻辑卡 + 2 张物理 UID 卡
    const c1 = parseWhitelistCardInput('6100000000000001');
    const u1 = parseWhitelistCardInput('04A1B2C3');
    const u2 = parseWhitelistCardInput('04112233445566');
    await bindWhitelistCard(uart, 1, c1);
    await bindWhitelistCard(uart, 1, u1);
    await bindWhitelistCard(uart, 1, u2);

    // 重复绑定被拒并反馈 ALREADY_EXISTS
    await expect(bindWhitelistCard(uart, 1, c1)).rejects.toThrow(/已在白名单中/);
    await expect(bindWhitelistCard(uart, 1, u1)).rejects.toThrow(/已在白名单中/);

    // 查询绑定个数与完整卡号列表
    const listed = await listWhitelistCards(uart, 1);
    expect(listed.status.totalCount).toBe(3);
    expect(listed.status.logicalCount).toBe(1);
    expect(listed.status.uidCount).toBe(2);
    expect(listed.entries.map((e) => [e.cardType, e.displayId])).toEqual([
      [CardWhitelistType.LOGICAL, '6100000000000001'],
      [CardWhitelistType.UID, '04A1B2C3'],
      [CardWhitelistType.UID, '04112233445566'],
    ]);

    // 2) 指定删除其中一张物理卡（精确卡号匹配）
    await deleteWhitelistCard(uart, 1, u1);
    await expect(deleteWhitelistCard(uart, 1, u1)).rejects.toThrow(/未找到/);
    const afterDel = await listWhitelistCards(uart, 1);
    expect(afterDel.status.totalCount).toBe(2);
    expect(afterDel.entries.map((e) => e.displayId)).toEqual([
      '6100000000000001',
      '04112233445566',
    ]);

    // 3) 按槽位索引删除第 0 张（逻辑卡）
    await deleteWhitelistCardByIndex(uart, 1, 0);
    const afterDelIdx = await listWhitelistCards(uart, 1);
    expect(afterDelIdx.status.totalCount).toBe(1);
    expect(afterDelIdx.status.logicalCount).toBe(0);
    expect(afterDelIdx.status.uidCount).toBe(1);
    expect(afterDelIdx.entries[0]?.displayId).toBe('04112233445566');

    // 4) 开启与关闭刷卡绑定窗口
    await setWhitelistBindWindow(uart, 1, 45);
    const stWin = await readWhitelistStatus(uart, 1);
    expect(stWin.bindRemainingS).toBe(45);
    now += 10_000;
    expect((await readWhitelistStatus(uart, 1)).bindRemainingS).toBe(35);
    await setWhitelistBindWindow(uart, 1, 0);
    expect((await readWhitelistStatus(uart, 1)).bindRemainingS).toBe(0);

    // 5) 写满 16 张物理卡后第 17 张报满表
    for (let i = 1; i < CARD_WL_MAX_PER_TYPE; i++) {
      const hex = `AA0000${i.toString(16).padStart(2, '0').toUpperCase()}`;
      await bindWhitelistCard(uart, 1, parseWhitelistCardInput(hex));
    }
    const fullSnap = await listWhitelistCards(uart, 1);
    expect(fullSnap.status.uidCount).toBe(16);
    expect(fullSnap.entries).toHaveLength(16);
    await expect(
      bindWhitelistCard(uart, 1, parseWhitelistCardInput('BB000099'))
    ).rejects.toThrow(/已满/);

    // 6) 一键清空全部（同时清空逻辑卡与物理卡并关闭窗口）
    await bindWhitelistCard(uart, 1, c1);
    await setWhitelistBindWindow(uart, 1, 30);
    await clearAllWhitelistCards(uart, 1);
    const cleared = await listWhitelistCards(uart, 1);
    expect(cleared.status.totalCount).toBe(0);
    expect(cleared.status.logicalCount).toBe(0);
    expect(cleared.status.uidCount).toBe(0);
    expect(cleared.status.bindRemainingS).toBe(0);
    expect(cleared.status.lastResult).toBe(CardWhitelistResult.OK);
    expect(cleared.entries).toEqual([]);
  });
});

describe('蓝牙通道白名单卡访问隔离与 L1 认证门禁', () => {
  it('BLE L0 仅允许读状态计数，禁止读卡号槽位与任何写操作；L1_USER 解锁全部操作，L1_RECOVERY 仍被拒', async () => {
    const auth = new MockModbusAuthSlave();
    const wl = new MockCardWhitelistSlave({ seedDefaults: true });
    const ble = makeCombinedIo(auth, wl, 'ble', 0);

    // BLE L0：可读 0x0328..0x032F（张数、使能、窗口）
    const stL0 = await readWhitelistStatus(ble, 1);
    expect(stL0.totalCount).toBe(2);
    expect(stL0.logicalCount).toBe(1);
    expect(stL0.uidCount).toBe(1);

    // BLE L0：读卡号槽位 (0x0380+) 与所有写操作均返回 0x04
    await expect(ble.readRegisters(1, 3, CARD_WL_REG_SLOTS_START, 9)).rejects.toThrow(/0x04/);
    await expect(listWhitelistCards(ble, 1)).rejects.toThrow(/0x04/);
    await expect(
      bindWhitelistCard(ble, 1, parseWhitelistCardInput('DEADBEEF'))
    ).rejects.toThrow(/0x04/);
    await expect(clearAllWhitelistCards(ble, 1)).rejects.toThrow(/0x04/);
    await expect(setWhitelistBindWindow(ble, 1, 30)).rejects.toThrow(/0x04/);
    await expect(ble.writeSingle(1, 6, CARD_WL_REG_STATUS_START, 0)).rejects.toThrow(/0x04/);

    // BLE 非法帧形写命令块（如部分写 0x0331）返回 0x02
    await expect(ble.writeSingle(1, 6, CARD_WL_REG_CMD_START + 1, 0)).rejects.toThrow(/0x02/);
    // 写只读槽位区返回 0x02
    await expect(ble.writeSingle(1, 6, CARD_WL_REG_SLOTS_START, 0)).rejects.toThrow(/0x02/);

    // 首次设 PIN 并自动 L1 登录
    const l1 = await setupInitialPinAndLogin(ble, 1, '246810');
    expect(l1.status.role).toBe(ModbusAuthRole.L1_USER);
    const recKey = await readEncryptedRecoveryKey(ble, 1, l1.sessionSecret, l1.sessionNonce);

    // BLE L1：可列出卡号、绑定、指定删除、开关刷卡窗口、清空
    const snapL1 = await listWhitelistCards(ble, 1);
    expect(snapL1.entries.map((e) => e.displayId)).toEqual(['6100000000000001', '04A1B2C3']);

    const added = parseWhitelistCardInput('DEADBEEF');
    await bindWhitelistCard(ble, 1, added);
    expect((await listWhitelistCards(ble, 1)).entries.map((e) => e.displayId)).toContain(
      'DEADBEEF'
    );
    await deleteWhitelistCard(ble, 1, added);
    expect((await listWhitelistCards(ble, 1)).entries.map((e) => e.displayId)).not.toContain(
      'DEADBEEF'
    );

    // 断开重连退回 L0，并用恢复密钥进入 L1_RECOVERY：不可查卡号也不可写白名单
    auth.onBleDisconnect(0);
    const recSession = await loginWithRecoveryKey(ble, 1, recKey);
    expect(recSession.status.role).toBe(ModbusAuthRole.L1_RECOVERY);
    await expect(listWhitelistCards(ble, 1)).rejects.toThrow(/0x04/);
    await expect(clearAllWhitelistCards(ble, 1)).rejects.toThrow(/0x04/);
  });
});
