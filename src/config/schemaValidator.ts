import type {
  AccessMode,
  ByteOrder,
  ModbusFunctionCode,
  ModeTag,
  ProtocolConfig,
  QuickViewMode,
  RegisterDataType,
  TransportKind,
} from '../types/protocol';

const VALID_ACCESS: AccessMode[] = ['ro', 'wo', 'rw'];
const VALID_FUNCS: ModbusFunctionCode[] = [1, 2, 3, 4, 5, 6, 15, 16];
const VALID_DATA_TYPES: RegisterDataType[] = [
  'uint16',
  'int16',
  'uint32',
  'int32',
  'uint64',
  'float32',
  'string',
  'ipv4',
  'mac',
  'bitmask',
  'datetime_packed',
  'trigger',
  'hex',
];
const VALID_BYTE_ORDERS: ByteOrder[] = ['ABCD', 'CDAB', 'BADC', 'DCBA'];
const VALID_MODE_TAGS: ModeTag[] = ['common', 'standard', 'accu', 'calibration'];
const VALID_QUICK_MODES: QuickViewMode[] = ['standard', 'accu', 'calibration'];
const VALID_TRANSPORTS: TransportKind[] = ['serial', 'ble'];

function validateTransportsField(val: unknown, label: string, errors: string[]): void {
  if (val === undefined) return;
  if (!Array.isArray(val) || val.length === 0) {
    errors.push(`${label}.transports 必须为非空数组`);
    return;
  }
  val.forEach((t, idx) => {
    if (!VALID_TRANSPORTS.includes(t as TransportKind)) {
      errors.push(`${label}.transports[${idx}] "${String(t)}" 无效`);
    }
  });
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  config?: ProtocolConfig;
}

export function validateProtocolConfig(input: unknown): ValidationResult {
  const errors: string[] = [];

  if (!input || typeof input !== 'object') {
    return { valid: false, errors: ['配置根节点必须为 JSON 对象'] };
  }

  const obj = input as Record<string, unknown>;

  if (typeof obj.protocolName !== 'string' || !obj.protocolName.trim()) {
    errors.push('缺少有效的 protocolName 字符串');
  }

  if (
    typeof obj.defaultSlaveAddress !== 'number' ||
    !Number.isInteger(obj.defaultSlaveAddress) ||
    obj.defaultSlaveAddress < 0 ||
    obj.defaultSlaveAddress > 255
  ) {
    errors.push('defaultSlaveAddress 必须为 0–255 的整数');
  }

  if (!obj.serialDefaults || typeof obj.serialDefaults !== 'object') {
    errors.push('缺少 serialDefaults 对象');
  } else {
    const sd = obj.serialDefaults as Record<string, unknown>;
    if (typeof sd.baudRate !== 'number' || sd.baudRate <= 0) {
      errors.push('serialDefaults.baudRate 必须为正数');
    }
    if (sd.dataBits !== 7 && sd.dataBits !== 8) {
      errors.push('serialDefaults.dataBits 必须为 7 或 8');
    }
    if (sd.stopBits !== 1 && sd.stopBits !== 2) {
      errors.push('serialDefaults.stopBits 必须为 1 或 2');
    }
    if (sd.parity !== 'none' && sd.parity !== 'even' && sd.parity !== 'odd') {
      errors.push('serialDefaults.parity 必须为 none / even / odd');
    }
  }

  const groupIds = new Set<string>();
  if (!Array.isArray(obj.groups) || obj.groups.length === 0) {
    errors.push('groups 必须为非空数组');
  } else {
    obj.groups.forEach((g, idx) => {
      if (!g || typeof g !== 'object') {
        errors.push(`groups[${idx}] 必须为对象`);
        return;
      }
      const go = g as Record<string, unknown>;
      if (typeof go.id !== 'string' || !go.id.trim()) {
        errors.push(`groups[${idx}].id 不能为空`);
      } else if (groupIds.has(go.id)) {
        errors.push(`groups[${idx}].id "${go.id}" 重复`);
      } else {
        groupIds.add(go.id);
      }
      if (typeof go.name !== 'string' || !go.name.trim()) {
        errors.push(`groups[${idx}].name 不能为空`);
      }
      if (go.modeTag !== undefined && !VALID_MODE_TAGS.includes(go.modeTag as ModeTag)) {
        errors.push(`groups[${idx}].modeTag 无效`);
      }
      validateTransportsField(go.transports, `groups[${idx}]`, errors);
    });
  }

  const regIds = new Set<string>();
  if (!Array.isArray(obj.registers)) {
    errors.push('registers 必须为数组');
  } else {
    obj.registers.forEach((r, idx) => {
      if (!r || typeof r !== 'object') {
        errors.push(`registers[${idx}] 必须为对象`);
        return;
      }
      const ro = r as Record<string, unknown>;
      const label = `registers[${idx}] (${String(ro.name || ro.id || idx)})`;

      if (typeof ro.id !== 'string' || !ro.id.trim()) {
        errors.push(`${label}: id 不能为空`);
      } else if (regIds.has(ro.id)) {
        errors.push(`${label}: id "${ro.id}" 重复`);
      } else {
        regIds.add(ro.id);
      }

      if (typeof ro.name !== 'string' || !ro.name.trim()) {
        errors.push(`${label}: name 不能为空`);
      }
      if (typeof ro.group !== 'string' || !groupIds.has(ro.group)) {
        errors.push(`${label}: group "${String(ro.group)}" 未在 groups 中定义`);
      }
      if (
        typeof ro.address !== 'number' ||
        !Number.isInteger(ro.address) ||
        ro.address < 0 ||
        ro.address > 0xffff
      ) {
        errors.push(`${label}: address 必须为 0–65535 的整数`);
      }
      if (
        typeof ro.length !== 'number' ||
        !Number.isInteger(ro.length) ||
        ro.length < 1 ||
        ro.length > 125
      ) {
        errors.push(`${label}: length 必须为 1–125 的整数`);
      }
      if (ro.segments !== undefined) {
        if (!Array.isArray(ro.segments) || ro.segments.length === 0) {
          errors.push(`${label}: segments 必须为非空数组`);
        } else {
          let totalLen = 0;
          let allSegValid = true;
          ro.segments.forEach((seg, sIdx) => {
            if (!seg || typeof seg !== 'object') {
              errors.push(`${label}.segments[${sIdx}] 必须为对象`);
              allSegValid = false;
              return;
            }
            const so = seg as Record<string, unknown>;
            if (
              typeof so.address !== 'number' ||
              !Number.isInteger(so.address) ||
              so.address < 0 ||
              so.address > 0xffff
            ) {
              errors.push(`${label}.segments[${sIdx}].address 必须为 0–65535 的整数`);
              allSegValid = false;
            }
            if (
              typeof so.length !== 'number' ||
              !Number.isInteger(so.length) ||
              so.length < 1 ||
              so.length > 125
            ) {
              errors.push(`${label}.segments[${sIdx}].length 必须为 1–125 的整数`);
              allSegValid = false;
            } else {
              totalLen += so.length;
            }
            if (so.code !== undefined && typeof so.code !== 'string') {
              errors.push(`${label}.segments[${sIdx}].code 必须为字符串`);
              allSegValid = false;
            }
          });
          if (allSegValid) {
            const firstSeg = ro.segments[0] as Record<string, unknown>;
            if (firstSeg.address !== ro.address) {
              errors.push(`${label}: segments[0].address 必须与 address 一致`);
            }
            if (totalLen !== ro.length) {
              errors.push(`${label}: segments 长度之和 (${totalLen}) 必须等于 length (${String(ro.length)})`);
            }
          }
        }
      }
      if (!VALID_ACCESS.includes(ro.access as AccessMode)) {
        errors.push(`${label}: access 必须为 ro / wo / rw`);
      }
      if (!VALID_DATA_TYPES.includes(ro.dataType as RegisterDataType)) {
        errors.push(`${label}: 不支持的 dataType "${String(ro.dataType)}"`);
      }
      if (ro.readFunc !== undefined && !VALID_FUNCS.includes(ro.readFunc as ModbusFunctionCode)) {
        errors.push(`${label}: 无效的 readFunc ${String(ro.readFunc)}`);
      }
      if (ro.writeFunc !== undefined && !VALID_FUNCS.includes(ro.writeFunc as ModbusFunctionCode)) {
        errors.push(`${label}: 无效的 writeFunc ${String(ro.writeFunc)}`);
      }
      if (ro.byteOrder !== undefined && !VALID_BYTE_ORDERS.includes(ro.byteOrder as ByteOrder)) {
        errors.push(`${label}: 无效的 byteOrder ${String(ro.byteOrder)}`);
      }
      if (ro.modeTag !== undefined && !VALID_MODE_TAGS.includes(ro.modeTag as ModeTag)) {
        errors.push(`${label}: 无效的 modeTag ${String(ro.modeTag)}`);
      }
      validateTransportsField(ro.transports, label, errors);
      if (ro.scale !== undefined && (typeof ro.scale !== 'number' || ro.scale === 0)) {
        errors.push(`${label}: scale 必须为非 0 数字`);
      }
    });
  }

  if (obj.quickSections !== undefined) {
    if (!Array.isArray(obj.quickSections)) {
      errors.push('quickSections 必须为数组');
    } else {
      const sectionIds = new Set<string>();
      obj.quickSections.forEach((sec, idx) => {
        if (!sec || typeof sec !== 'object') {
          errors.push(`quickSections[${idx}] 必须为对象`);
          return;
        }
        const so = sec as Record<string, unknown>;
        if (typeof so.id !== 'string' || !so.id.trim()) {
          errors.push(`quickSections[${idx}].id 不能为空`);
        } else if (sectionIds.has(so.id)) {
          errors.push(`quickSections[${idx}].id "${so.id}" 重复`);
        } else {
          sectionIds.add(so.id);
        }
        if (typeof so.title !== 'string' || !so.title.trim()) {
          errors.push(`quickSections[${idx}].title 不能为空`);
        }
        if (so.modes !== undefined) {
          if (!Array.isArray(so.modes) || so.modes.length === 0) {
            errors.push(`quickSections[${idx}].modes 必须为非空数组`);
          } else {
            so.modes.forEach((m, mIdx) => {
              if (!VALID_QUICK_MODES.includes(m as QuickViewMode)) {
                errors.push(`quickSections[${idx}].modes[${mIdx}] "${String(m)}" 无效`);
              }
            });
          }
        }
        validateTransportsField(so.transports, `quickSections[${idx}]`, errors);
        if (so.kpiRegisterIds !== undefined) {
          if (!Array.isArray(so.kpiRegisterIds)) {
            errors.push(`quickSections[${idx}].kpiRegisterIds 必须为数组`);
          } else {
            so.kpiRegisterIds.forEach((rid, kIdx) => {
              if (typeof rid !== 'string' || !regIds.has(rid)) {
                errors.push(
                  `quickSections[${idx}].kpiRegisterIds[${kIdx}] "${String(rid)}" 未在 registers 中定义`
                );
              }
            });
          }
        }
        if (!Array.isArray(so.registerIds)) {
          errors.push(`quickSections[${idx}].registerIds 必须为数组`);
        } else {
          so.registerIds.forEach((rid, rIdx) => {
            if (typeof rid !== 'string' || !regIds.has(rid)) {
              errors.push(`quickSections[${idx}].registerIds[${rIdx}] "${String(rid)}" 未在 registers 中定义`);
            }
          });
        }
      });
    }
  }

  if (obj.quickActionIds !== undefined) {
    if (!Array.isArray(obj.quickActionIds)) {
      errors.push('quickActionIds 必须为数组');
    } else {
      obj.quickActionIds.forEach((rid, idx) => {
        if (typeof rid !== 'string' || !regIds.has(rid)) {
          errors.push(`quickActionIds[${idx}] "${String(rid)}" 未在 registers 中定义`);
        }
      });
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, errors: [], config: input as ProtocolConfig };
}
