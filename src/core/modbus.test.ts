import { describe, expect, it } from 'vitest';
import defaultJson from '../config/aevac-rtx5.modbus.json';
import { mergeDefaultQuickMeta } from '../config/defaultConfig';
import { validateProtocolConfig } from '../config/schemaValidator';
import { decodeRegisterValue, encodeRegisterValue } from './dataCodec';
import {
  appendCrc16,
  buildReadRequest,
  crc16Modbus,
  getRegisterSegments,
  parseModbusResponse,
  planBatchReadChunks,
  planBatchWriteChunks,
  verifyCrc16,
} from './modbusRtu';
import { AnsiStreamParser, parseAnsiText } from './ansiParser';
import { MixedStreamSplitter } from './streamSplitter';
import type { ProtocolConfig, RegisterDef } from '../types/protocol';

describe('aevac-rtx5 default config', () => {
  it('passes schema validation and contains standard, accu and calibration modes', () => {
    const res = validateProtocolConfig(defaultJson);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    const modes = new Set(res.config!.registers.map((r) => r.modeTag));
    expect(modes.has('standard')).toBe(true);
    expect(modes.has('accu')).toBe(true);
    expect(modes.has('calibration')).toBe(true);
    expect(modes.has('common')).toBe(true);
    const quickSections = res.config!.quickSections ?? [];
    for (const m of ['standard', 'accu', 'calibration'] as const) {
      const modeSections = quickSections.filter((s) => !s.modes || s.modes.includes(m));
      expect(modeSections.length).toBeGreaterThanOrEqual(4);
    }
    const stdIds = quickSections.filter((s) => s.modes?.includes('standard')).map((s) => s.id);
    const accuIds = quickSections.filter((s) => s.modes?.includes('accu')).map((s) => s.id);
    const calIds = quickSections.filter((s) => s.modes?.includes('calibration')).map((s) => s.id);
    expect(stdIds).not.toEqual(accuIds);
    expect(accuIds).not.toEqual(calIds);
    expect(stdIds).not.toEqual(calIds);
    expect(res.config!.quickActionIds).toEqual(['p103_save_param', 'p107_soft_reset']);
  });

  it('rejects quickSections referencing unknown register ids', () => {
    const broken = {
      ...structuredClone(defaultJson),
      quickSections: [
        { id: 'bad', title: '无效分区', registerIds: ['non_existent_reg'] },
      ],
    };
    const res = validateProtocolConfig(broken);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('non_existent_reg'))).toBe(true);
  });

  it('defines 128B segmented domain/qrcode and relocates RN8209C to 0x0300-0x031F without overlap', () => {
    const res = validateProtocolConfig(defaultJson);
    expect(res.valid).toBe(true);
    const regs = res.config!.registers;
    const byId = new Map(regs.map((r) => [r.id, r]));

    const domain = byId.get('p189_domain')!;
    expect(domain.address).toBe(0x00bc);
    expect(domain.length).toBe(64);
    expect(domain.segments).toEqual([
      { address: 0x00bc, length: 32, code: 'P189-P220' },
      { address: 0x01e2, length: 32, code: 'P483-P514' },
    ]);

    const qrcode = byId.get('p267_qrcode')!;
    expect(qrcode.address).toBe(0x010a);
    expect(qrcode.length).toBe(64);
    expect(qrcode.segments).toEqual([
      { address: 0x010a, length: 32, code: 'P267-P298' },
      { address: 0x0202, length: 32, code: 'P515-P546' },
    ]);

    const calRegs = regs.filter((r) => r.group === 'rn8209_cal');
    expect(calRegs.length).toBeGreaterThan(0);
    expect(byId.get('rn_state')?.address).toBe(0x0300);
    expect(byId.get('rn_cmd')?.address).toBe(0x0302);
    expect(byId.get('rn_ref_cur')?.address).toBe(0x0304);
    expect(byId.get('rn_ref_cur')?.description).toContain('1000 (10.00A)');
    expect(byId.get('rn_igain')?.address).toBe(0x031e);
    for (const r of calRegs) {
      expect(r.address).toBeGreaterThanOrEqual(0x0300);
      expect(r.address + r.length - 1).toBeLessThanOrEqual(0x031f);
    }

    // 常规 + 通用 + 校表所有分段地址不得重叠
    const occupied = new Map<number, string>();
    for (const r of regs) {
      if (r.modeTag === 'accu') continue;
      for (const seg of getRegisterSegments(r)) {
        for (let a = seg.address; a < seg.address + seg.length; a++) {
          expect(occupied.has(a)).toBe(false);
          occupied.set(a, r.id);
        }
      }
    }
  });

  it('rejects invalid segmented register definitions', () => {
    const base = structuredClone(defaultJson) as ProtocolConfig;
    const domain = base.registers.find((r) => r.id === 'p189_domain')!;
    domain.segments = [
      { address: 0x00bc, length: 32 },
      { address: 0x01e2, length: 16 },
    ];
    const badLen = validateProtocolConfig(base);
    expect(badLen.valid).toBe(false);
    expect(badLen.errors.some((e) => e.includes('segments 长度之和'))).toBe(true);

    const base2 = structuredClone(defaultJson) as ProtocolConfig;
    const domain2 = base2.registers.find((r) => r.id === 'p189_domain')!;
    domain2.segments = [
      { address: 0x00bd, length: 32 },
      { address: 0x01e2, length: 32 },
    ];
    const badAddr = validateProtocolConfig(base2);
    expect(badAddr.valid).toBe(false);
    expect(badAddr.errors.some((e) => e.includes('segments[0].address'))).toBe(true);
  });

  it('migrates legacy cached domain/qrcode and 0x0200 RN8209C configs', () => {
    const legacy = structuredClone(defaultJson) as ProtocolConfig;
    const domain = legacy.registers.find((r) => r.id === 'p189_domain')!;
    domain.length = 32;
    delete domain.segments;
    const qrcode = legacy.registers.find((r) => r.id === 'p267_qrcode')!;
    qrcode.length = 32;
    delete qrcode.segments;
    for (const r of legacy.registers) {
      if (r.group === 'rn8209_cal') {
        r.address -= 0x0100;
      }
    }
    const refCur = legacy.registers.find((r) => r.id === 'rn_ref_cur')!;
    refCur.description = '0.01A 单位，初始 500 (5.00A)';
    const calGroup = legacy.groups.find((g) => g.id === 'rn8209_cal')!;
    calGroup.description = '0x0200–0x021F 电表校表区';

    const migrated = mergeDefaultQuickMeta(legacy);
    expect(validateProtocolConfig(migrated).valid).toBe(true);
    expect(migrated.registers.find((r) => r.id === 'p189_domain')?.segments?.length).toBe(2);
    expect(migrated.registers.find((r) => r.id === 'p267_qrcode')?.segments?.length).toBe(2);
    expect(migrated.registers.find((r) => r.id === 'rn_state')?.address).toBe(0x0300);
    expect(migrated.registers.find((r) => r.id === 'rn_cmd')?.address).toBe(0x0302);
    expect(migrated.registers.find((r) => r.id === 'rn_ref_cur')?.description).toContain('1000 (10.00A)');
    expect(migrated.groups.find((g) => g.id === 'rn8209_cal')?.description).toContain('0x0300');

    // 已在 0x0300 地址段的旧缓存也应同步更新 10A 默认电流描述
    const cachedAt0300 = structuredClone(defaultJson) as ProtocolConfig;
    cachedAt0300.registers.find((r) => r.id === 'rn_ref_cur')!.description = '0.01A 单位，初始 500 (5.00A)';
    const patched0300 = mergeDefaultQuickMeta(cachedAt0300);
    expect(patched0300.registers.find((r) => r.id === 'rn_ref_cur')?.description).toContain('1000 (10.00A)');
  });

  it('defines 0x0320-0x0325 BLE seamless registers and migrates legacy cached configs', () => {
    const res = validateProtocolConfig(defaultJson);
    expect(res.valid).toBe(true);
    const cfg = res.config!;
    const bleRegs = cfg.registers.filter((r) => r.group === 'ble_seamless');
    expect(bleRegs.map((r) => [r.id, r.address])).toEqual([
      ['ble_smls_enable', 0x0320],
      ['ble_smls_pair_window', 0x0321],
      ['ble_smls_clear_bonds', 0x0322],
      ['ble_smls_bond_count', 0x0323],
      ['ble_smls_max_bonds', 0x0324],
      ['ble_smls_state', 0x0325],
      ['ble_auth_reset', 0x034f],
    ]);
    expect(bleRegs.find((r) => r.id === 'ble_smls_clear_bonds')?.dangerous).toBe(true);
    expect(bleRegs.find((r) => r.id === 'ble_smls_clear_bonds')?.isolatedWrite).toBe(true);
    expect(bleRegs.find((r) => r.id === 'ble_auth_reset')?.transports).toEqual(['serial']);

    // 模拟未包含无感蓝牙分组/寄存器的旧缓存，应自动补齐分组、寄存器及常用卡片
    const legacy = structuredClone(defaultJson) as ProtocolConfig;
    legacy.groups = legacy.groups.filter((g) => g.id !== 'ble_seamless');
    legacy.registers = legacy.registers.filter((r) => r.group !== 'ble_seamless');
    legacy.quickSections = legacy.quickSections?.filter((s) => s.id !== 'ble_seamless_card');

    const migrated = mergeDefaultQuickMeta(legacy);
    expect(validateProtocolConfig(migrated).valid).toBe(true);
    expect(migrated.groups.some((g) => g.id === 'ble_seamless')).toBe(true);
    expect(migrated.registers.filter((r) => r.group === 'ble_seamless').length).toBe(7);
    expect(migrated.quickSections?.some((s) => s.id === 'ble_seamless_card')).toBe(true);
  });

  it('defines 0x0056-0x005A temperature registers as signed 0.1℃ int16', () => {
    const res = validateProtocolConfig(defaultJson);
    expect(res.valid).toBe(true);
    const byAddr = new Map(res.config!.registers.map((r) => [r.address, r]));
    const expected: Array<[number, string]> = [
      [0x0056, 'p087_temp_l_in'],
      [0x0057, 'p088_temp_n_in'],
      [0x0058, 'p089_temp_l_out'],
      [0x0059, 'p090_temp_n_out'],
      [0x005a, 'p091_temp_inner'],
    ];
    for (const [addr, id] of expected) {
      const reg = byAddr.get(addr);
      expect(reg?.id).toBe(id);
      expect(reg?.dataType).toBe('int16');
      expect(reg?.scale).toBe(0.1);
      expect(reg?.unit).toBe('℃');
      expect(reg?.access).toBe('ro');
    }
    const nOut = byAddr.get(0x0059)!;
    expect(decodeRegisterValue(nOut, [253]).displayValue).toBe('25.3 ℃');
    expect(decodeRegisterValue(nOut, [0xffce]).displayValue).toBe('-5.0 ℃');
  });

  it('includes WiFi config and status monitor sections in standard quick mode', () => {
    const res = validateProtocolConfig(defaultJson);
    expect(res.valid).toBe(true);
    const stdSections = (res.config!.quickSections ?? []).filter((s) =>
      s.modes?.includes('standard')
    );
    const byId = new Map(stdSections.map((s) => [s.id, s]));

    const wifiSec = byId.get('wifi_config');
    expect(wifiSec).toBeDefined();
    expect(wifiSec?.registerIds).toEqual(['p109_wifi_ssid', 'p125_wifi_pwd']);

    const monitorSec = byId.get('status_monitor');
    expect(monitorSec).toBeDefined();
    expect(monitorSec?.kpiRegisterIds).toEqual(['p407_gun_temp', 'p090_temp_n_out', 'p099_cp_vol']);
    expect(monitorSec?.registerIds).toEqual([
      'p407_gun_temp',
      'p090_temp_n_out',
      'p099_cp_vol',
      'p098_alarm',
    ]);
  });

  it('decodes P056 RSSI as signed int16 for both WiFi dBm and 4G CSQ', () => {
    const res = validateProtocolConfig(defaultJson);
    expect(res.valid).toBe(true);
    const rssi = res.config!.registers.find((r) => r.id === 'p056_rssi');
    expect(rssi?.address).toBe(0x0037);
    expect(rssi?.dataType).toBe('int16');
    expect(decodeRegisterValue(rssi!, [65490]).displayValue).toBe('-46');
    expect(decodeRegisterValue(rssi!, [24]).displayValue).toBe('24');
  });
});

describe('Modbus RTU CRC & framing', () => {
  it('computes standard Modbus CRC-16 correctly', () => {
    const req = buildReadRequest(1, 3, 0x0000, 2);
    expect(Array.from(req)).toEqual([0x01, 0x03, 0x00, 0x00, 0x00, 0x02, 0xc4, 0x0b]);
    expect(verifyCrc16(req)).toBe(true);
    expect(crc16Modbus(new Uint8Array([0x01, 0x03, 0x00, 0x00, 0x00, 0x02]))).toBe(0x0bc4);
  });

  it('parses exception response with Chinese message', () => {
    const exFrame = appendCrc16(new Uint8Array([0x01, 0x86, 0x03]));
    const parsed = parseModbusResponse(exFrame);
    expect(parsed.ok).toBe(false);
    expect(parsed.isException).toBe(true);
    expect(parsed.exceptionCode).toBe(0x03);
    expect(parsed.exceptionMessage).toContain('03');
  });
});

describe('Data codec', () => {
  it('round-trips float32, ipv4, mac, string, datetime_packed and bitmask', () => {
    const floatDef: RegisterDef = {
      id: 'f',
      name: 'V',
      group: 'g',
      address: 65,
      length: 2,
      access: 'rw',
      dataType: 'float32',
      byteOrder: 'ABCD',
      unit: 'V',
    };
    const fRegs = encodeRegisterValue(floatDef, '220.5');
    expect(decodeRegisterValue(floatDef, fRegs).editValue).toBe('220.5');

    const ipDef: RegisterDef = {
      id: 'ip',
      name: 'IP',
      group: 'g',
      address: 40,
      length: 2,
      access: 'rw',
      dataType: 'ipv4',
    };
    const ipRegs = encodeRegisterValue(ipDef, '192.168.1.100');
    expect(decodeRegisterValue(ipDef, ipRegs).displayValue).toBe('192.168.1.100');

    const macDef: RegisterDef = {
      id: 'mac',
      name: 'MAC',
      group: 'g',
      address: 262,
      length: 3,
      access: 'rw',
      dataType: 'mac',
    };
    const macRegs = encodeRegisterValue(macDef, '02:11:22:33:44:55');
    expect(decodeRegisterValue(macDef, macRegs).displayValue).toBe('02:11:22:33:44:55');

    const strDef: RegisterDef = {
      id: 's',
      name: 'SN',
      group: 'g',
      address: 10,
      length: 8,
      access: 'rw',
      dataType: 'string',
    };
    const strRegs = encodeRegisterValue(strDef, 'AEVAC-01');
    expect(decodeRegisterValue(strDef, strRegs).editValue).toBe('AEVAC-01');

    const emptyStrRegs = encodeRegisterValue(strDef, '');
    expect(emptyStrRegs).toEqual(new Array(8).fill(0));
    const decodedEmpty = decodeRegisterValue(strDef, emptyStrRegs);
    expect(decodedEmpty.editValue).toBe('');
    expect(decodedEmpty.displayValue).toBe('(空)');

    const dtDef: RegisterDef = {
      id: 'dt',
      name: 'Time',
      group: 'g',
      address: 177,
      length: 3,
      access: 'rw',
      dataType: 'datetime_packed',
    };
    const dtRegs = encodeRegisterValue(dtDef, '2026-12-03 15:30:45');
    expect(decodeRegisterValue(dtDef, dtRegs).displayValue).toBe('2026-12-03 15:30:45');

    const bmDef: RegisterDef = {
      id: 'bm',
      name: 'Alarm',
      group: 'g',
      address: 97,
      length: 1,
      access: 'ro',
      dataType: 'bitmask',
      bitMap: { '0': '急停', '5': '漏电' },
    };
    expect(decodeRegisterValue(bmDef, [0x0021]).displayValue).toContain('急停');
    expect(decodeRegisterValue(bmDef, [0x0021]).displayValue).toContain('漏电');
  });
});

describe('MixedStreamSplitter', () => {
  it('separates leading and trailing device logs from a valid Modbus RTU response', () => {
    const frames: Uint8Array[] = [];
    const logs: Array<{ text: string; source: string }> = [];

    const splitter = new MixedStreamSplitter({
      onModbusFrame: (f) => frames.push(f),
      onLogChunk: (b, source) => logs.push({ text: new TextDecoder().decode(b), source }),
    });

    splitter.setPendingRequest({
      id: 1,
      slave: 1,
      func: 3,
      startAddress: 0x0041,
      quantity: 2,
      txBytes: buildReadRequest(1, 3, 0x0041, 2),
      sentAt: Date.now(),
      timeoutMs: 500,
      summary: 'test',
    });

    const prefix = new TextEncoder().encode('[I/chg] voltage sampling\r\n');
    const resp = appendCrc16(new Uint8Array([0x01, 0x03, 0x04, 0x43, 0x5c, 0x80, 0x00]));
    const suffix = new TextEncoder().encode('[I/chg] done\r\n');

    const stream = new Uint8Array(prefix.length + resp.length + suffix.length);
    stream.set(prefix, 0);
    stream.set(resp, prefix.length);
    stream.set(suffix, prefix.length + resp.length);

    // 模拟分片到达
    splitter.push(stream.slice(0, 12));
    splitter.push(stream.slice(12, prefix.length + 4));
    splitter.push(stream.slice(prefix.length + 4));

    expect(frames.length).toBe(1);
    expect(Array.from(frames[0])).toEqual(Array.from(resp));
    expect(logs.map((l) => l.text).join('')).toContain('voltage sampling');
    expect(logs.map((l) => l.text).join('')).toContain('done');
  });

  it('routes corrupted/unparsed Modbus bytes to log as parse_fail on timeout', () => {
    const frames: Uint8Array[] = [];
    const logs: Array<{ bytes: Uint8Array; source: string }> = [];

    const splitter = new MixedStreamSplitter({
      onModbusFrame: (f) => frames.push(f),
      onLogChunk: (bytes, source) => logs.push({ bytes, source }),
    });

    splitter.setPendingRequest({
      id: 2,
      slave: 1,
      func: 3,
      startAddress: 0,
      quantity: 1,
      txBytes: buildReadRequest(1, 3, 0, 1),
      sentAt: Date.now(),
      timeoutMs: 500,
      summary: 'bad crc',
    });

    // 故意损坏 CRC
    splitter.push(new Uint8Array([0x01, 0x03, 0x02, 0x00, 0x06, 0xde, 0xad]));
    expect(frames.length).toBe(0);

    splitter.flushPendingTimeout();
    expect(logs.length).toBe(1);
    expect(logs[0].source).toBe('parse_fail');
    expect(logs[0].bytes.length).toBe(7);
  });
});

describe('Batch read/write planners', () => {
  it('merges contiguous registers without crossing holes and respects isolatedWrite', () => {
    const regs: RegisterDef[] = [
      { id: 'a', name: 'A', group: 'g', address: 0x0302, length: 1, access: 'wo', dataType: 'uint16', isolatedWrite: true },
      { id: 'b', name: 'B', group: 'g', address: 0x0303, length: 1, access: 'rw', dataType: 'uint16' },
      { id: 'c', name: 'C', group: 'g', address: 0x0304, length: 1, access: 'rw', dataType: 'uint16' },
      { id: 'd', name: 'D', group: 'g', address: 0x0306, length: 1, access: 'ro', dataType: 'uint16' },
    ];

    const readChunks = planBatchReadChunks(regs);
    expect(readChunks.length).toBe(2);
    expect(readChunks[0].startAddress).toBe(0x0303);
    expect(readChunks[0].quantity).toBe(2);
    expect(readChunks[1].startAddress).toBe(0x0306);
    expect(readChunks[1].quantity).toBe(1);

    const writeChunks = planBatchWriteChunks([
      { reg: regs[0], regs: [6] },
      { reg: regs[1], regs: [2200] },
      { reg: regs[2], regs: [500] },
    ]);
    expect(writeChunks.length).toBe(2);
    expect(writeChunks[0].startAddress).toBe(0x0302);
    expect(writeChunks[0].func).toBe(6);
    expect(writeChunks[1].startAddress).toBe(0x0303);
    expect(writeChunks[1].func).toBe(16);
    expect(writeChunks[1].regs).toEqual([2200, 500]);
  });

  it('splits 128B segmented string registers across two non-contiguous 32-reg chunks and reassembles cleanly', () => {
    const domainDef: RegisterDef = {
      id: 'p189_domain',
      name: '主服务器域名 (128B)',
      group: 'rated_and_server',
      address: 0x00bc,
      length: 64,
      segments: [
        { address: 0x00bc, length: 32, code: 'P189-P220' },
        { address: 0x01e2, length: 32, code: 'P483-P514' },
      ],
      readFunc: 3,
      writeFunc: 16,
      access: 'rw',
      dataType: 'string',
    };
    const chooseDef: RegisterDef = {
      id: 'p188_addr_choose',
      name: '地址模式',
      group: 'rated_and_server',
      address: 0x00bb,
      length: 1,
      readFunc: 3,
      writeFunc: 6,
      access: 'rw',
      dataType: 'uint16',
    };

    const longDomain =
      'mqtt>mqtt.very-long-domain-name.example.com:20070/http>http.very-long-domain-name.example.com:40001';
    expect(longDomain.length).toBeGreaterThan(64);
    expect(longDomain.length).toBeLessThanOrEqual(128);

    const encoded = encodeRegisterValue(domainDef, longDomain);
    expect(encoded.length).toBe(64);
    expect(decodeRegisterValue(domainDef, encoded).editValue).toBe(longDomain);

    // 精确 128 字节边界测试
    const max128 = 'A'.repeat(64) + 'B'.repeat(64);
    const enc128 = encodeRegisterValue(domainDef, max128);
    expect(enc128.length).toBe(64);
    expect(decodeRegisterValue(domainDef, enc128).editValue).toBe(max128);

    // 批量读规划：0x00BB(1) + 0x00BC(32) 合并为第 1 块，0x01E2(32) 为第 2 块
    const readChunks = planBatchReadChunks([chooseDef, domainDef]);
    expect(readChunks.length).toBe(2);
    expect(readChunks[0].startAddress).toBe(0x00bb);
    expect(readChunks[0].quantity).toBe(33);
    expect(readChunks[0].slices.length).toBe(2);
    expect(readChunks[1].startAddress).toBe(0x01e2);
    expect(readChunks[1].quantity).toBe(32);
    expect(readChunks[1].slices[0].targetOffset).toBe(32);

    // 按 slices 重组完整 64 寄存器并解码
    const mockWire = new Map<number, number>();
    mockWire.set(0x00bb, 1);
    encoded.slice(0, 32).forEach((v, idx) => mockWire.set(0x00bc + idx, v));
    encoded.slice(32, 64).forEach((v, idx) => mockWire.set(0x01e2 + idx, v));

    const assembled = new Array<number>(64).fill(0);
    for (const chunk of readChunks) {
      const resp = Array.from({ length: chunk.quantity }, (_, i) => mockWire.get(chunk.startAddress + i) ?? 0);
      for (const s of chunk.slices) {
        if (s.reg.id === domainDef.id) {
          for (let k = 0; k < s.length; k++) {
            assembled[s.targetOffset + k] = resp[s.chunkOffset + k];
          }
        }
      }
    }
    expect(decodeRegisterValue(domainDef, assembled).editValue).toBe(longDomain);

    // 批量写规划：前 64B (0x00BC) 与后 64B (0x01E2) 独立按序拆分
    const writeChunks = planBatchWriteChunks([
      { reg: chooseDef, regs: [1] },
      { reg: domainDef, regs: encoded },
    ]);
    expect(writeChunks.length).toBe(3);
    expect(writeChunks[0].startAddress).toBe(0x00bb);
    expect(writeChunks[0].func).toBe(6);
    expect(writeChunks[1].startAddress).toBe(0x00bc);
    expect(writeChunks[1].func).toBe(16);
    expect(writeChunks[1].regs).toEqual(encoded.slice(0, 32));
    expect(writeChunks[2].startAddress).toBe(0x01e2);
    expect(writeChunks[2].func).toBe(16);
    expect(writeChunks[2].regs).toEqual(encoded.slice(32, 64));
  });
});

describe('AnsiStreamParser', () => {
  it('persists color and bold state across multi-line JSON logs until reset', () => {
    const parser = new AnsiStreamParser();

    const line1 = parser.parse('\x1b[1;36m');
    expect(line1).toEqual([{ text: '' }]);

    const line2 = parser.parse('< {');
    expect(line2).toEqual([{ text: '< {', color: '#22d3ee', backgroundColor: undefined, bold: true }]);

    const line3 = parser.parse('<     "code": 200');
    expect(line3).toEqual([
      { text: '<     "code": 200', color: '#22d3ee', backgroundColor: undefined, bold: true },
    ]);

    const line4 = parser.parse('\x1b[0m');
    expect(line4).toEqual([{ text: '' }]);

    const line5 = parser.parse('plain text');
    expect(line5).toEqual([{ text: 'plain text', color: undefined, backgroundColor: undefined, bold: false }]);
  });

  it('reassembles split ANSI escape sequences across chunks', () => {
    const parser = new AnsiStreamParser();

    const part1 = parser.parse('prefix \x1b[1;3');
    expect(part1).toEqual([{ text: 'prefix ', color: undefined, backgroundColor: undefined, bold: false }]);

    const part2 = parser.parse('3mwarning\x1b[0m tail');
    expect(part2).toEqual([
      { text: 'warning', color: '#facc15', backgroundColor: undefined, bold: true },
      { text: ' tail', color: undefined, backgroundColor: undefined, bold: false },
    ]);
  });

  it('supports foreground, background and partial resets', () => {
    const segs = parseAnsiText('\x1b[1;32;40mOK\x1b[49;22m plain-green\x1b[39m default');
    expect(segs).toEqual([
      { text: 'OK', color: '#4ade80', backgroundColor: '#0f172a', bold: true },
      { text: ' plain-green', color: '#4ade80', backgroundColor: undefined, bold: false },
      { text: ' default', color: undefined, backgroundColor: undefined, bold: false },
    ]);
  });
});
