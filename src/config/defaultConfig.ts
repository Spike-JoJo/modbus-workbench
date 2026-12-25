import rawDefaultConfig from './aevac-rtx5.modbus.json';
import type { ProtocolConfig } from '../types/protocol';
import { validateProtocolConfig } from './schemaValidator';

export const STORAGE_KEY = 'modbus_workbench_protocol_config_v1';

export function getDefaultProtocolConfig(): ProtocolConfig {
  return structuredClone(rawDefaultConfig as ProtocolConfig);
}

export function mergeDefaultQuickMeta(config: ProtocolConfig): ProtocolConfig {
  const def = rawDefaultConfig as ProtocolConfig;
  const defRegMap = new Map(def.registers.map((r) => [r.id, r]));
  const regIdSet = new Set(config.registers.map((r) => r.id));

  let next = config;

  // 兼容旧缓存：
  // 1) p056_rssi 从 uint16 修正为有符号 int16
  // 2) p189_domain / p267_qrcode 升级为 128B 分段读写定义（原址 + 扩展址）
  // 3) rn8209_cal 校表区从旧地址 0x0200-0x021F (512-543) 迁移至 0x0300-0x031F (768-799)
  let regPatched = false;
  const patchedRegs = next.registers.map((r) => {
    const defReg = defRegMap.get(r.id);
    if (!defReg) return r;

    if (r.id === 'p056_rssi' && r.address === defReg.address && r.dataType === 'uint16') {
      regPatched = true;
      return {
        ...r,
        name: defReg.name,
        dataType: defReg.dataType,
        description: defReg.description,
      };
    }

    if (
      (r.id === 'p189_domain' || r.id === 'p267_qrcode') &&
      r.address === defReg.address &&
      r.length === 32 &&
      !r.segments &&
      defReg.segments
    ) {
      regPatched = true;
      return {
        ...r,
        code: defReg.code,
        name: defReg.name,
        length: defReg.length,
        segments: structuredClone(defReg.segments),
        description: defReg.description,
      };
    }

    if (
      r.group === 'rn8209_cal' &&
      r.address >= 0x0200 &&
      r.address <= 0x021f &&
      defReg.address === r.address + 0x0100
    ) {
      regPatched = true;
      return {
        ...r,
        address: defReg.address,
        description: defReg.description ?? r.description,
      };
    }

    if (
      (r.id === 'rn_ref_cur' && r.description?.includes('500 (5.00A)')) ||
      (r.id === 'rn_cmd' && r.description === '必须单独写入 0x0302，不能与 0x0303–0x0305 合并写入；需 accu_mode=0')
    ) {
      regPatched = true;
      return {
        ...r,
        description: defReg.description,
      };
    }

    if (r.transports === undefined && defReg.transports) {
      regPatched = true;
      return {
        ...r,
        transports: [...defReg.transports],
        description: defReg.description ?? r.description,
      };
    }

    return r;
  });
  if (regPatched) {
    next = { ...next, registers: patchedRegs };
  }

  const defCalGroup = def.groups.find((g) => g.id === 'rn8209_cal');
  if (defCalGroup) {
    let groupPatched = false;
    const patchedGroups = next.groups.map((g) => {
      if (g.id === 'rn8209_cal' && g.description?.includes('0x0200')) {
        groupPatched = true;
        return { ...g, description: defCalGroup.description };
      }
      return g;
    });
    if (groupPatched) {
      next = { ...next, groups: patchedGroups };
    }
  }

  // 4) 向旧缓存补齐新增的无感蓝牙与白名单卡管理分组、transports 标记及寄存器定义
  for (const groupId of ['ble_seamless', 'card_whitelist'] as const) {
    const defGroup = def.groups.find((g) => g.id === groupId);
    if (defGroup) {
      if (!next.groups.some((g) => g.id === groupId)) {
        next = { ...next, groups: [...next.groups, structuredClone(defGroup)] };
      } else {
        let groupPatched = false;
        const patchedGroups = next.groups.map((g) => {
          if (g.id === groupId && !g.transports && defGroup.transports) {
            groupPatched = true;
            return { ...g, transports: [...defGroup.transports], description: defGroup.description };
          }
          return g;
        });
        if (groupPatched) {
          next = { ...next, groups: patchedGroups };
        }
      }
    }
    const missingRegs = def.registers.filter((r) => r.group === groupId && !regIdSet.has(r.id));
    if (missingRegs.length > 0) {
      const cloned = missingRegs.map((r) => structuredClone(r));
      next = { ...next, registers: [...next.registers, ...cloned] };
      for (const r of cloned) {
        regIdSet.add(r.id);
      }
    }
  }

  const hasValidModeQuick =
    Boolean(config.quickSections?.some((sec) => sec.modes && sec.modes.length > 0)) &&
    !config.quickSections?.some((sec) => sec.modes?.includes('all' as never));
  if ((!config.quickSections || !hasValidModeQuick) && def.quickSections) {
    const matched = def.quickSections
      .map((sec) => ({
        ...sec,
        kpiRegisterIds: sec.kpiRegisterIds?.filter((id) => regIdSet.has(id)),
        registerIds: sec.registerIds.filter((id) => regIdSet.has(id)),
      }))
      .filter((sec) => sec.registerIds.length > 0);
    if (matched.length > 0) {
      next = { ...next, quickSections: matched };
    }
  } else if (config.quickSections && def.quickSections) {
    const merged = config.quickSections.map((sec) => {
      // 兼容旧缓存：向已存在的内置 status_monitor 补齐新增的 p099_cp_vol
      if (sec.id === 'status_monitor' && regIdSet.has('p099_cp_vol') && !sec.registerIds.includes('p099_cp_vol')) {
        const defMonitor = def.quickSections!.find((d) => d.id === 'status_monitor');
        const nextKpis = sec.kpiRegisterIds?.includes('p099_cp_vol')
          ? sec.kpiRegisterIds
          : [...(sec.kpiRegisterIds ?? []), 'p099_cp_vol'];
        const alarmIdx = sec.registerIds.indexOf('p098_alarm');
        const nextRegs = [...sec.registerIds];
        if (alarmIdx !== -1) {
          nextRegs.splice(alarmIdx, 0, 'p099_cp_vol');
        } else {
          nextRegs.push('p099_cp_vol');
        }
        return {
          ...sec,
          subtitle: defMonitor?.subtitle ?? sec.subtitle,
          kpiRegisterIds: nextKpis,
          registerIds: nextRegs,
        };
      }
      // 兼容旧缓存：向已存在的内置 ble_seamless_card 补齐 transports 与 ble_auth_reset
      if (sec.id === 'ble_seamless_card') {
        const defBleCard = def.quickSections!.find((d) => d.id === 'ble_seamless_card');
        const needTransports = !sec.transports && Boolean(defBleCard?.transports);
        const needResetReg = regIdSet.has('ble_auth_reset') && !sec.registerIds.includes('ble_auth_reset');
        if (needTransports || needResetReg) {
          return {
            ...sec,
            subtitle: defBleCard?.subtitle ?? sec.subtitle,
            transports: sec.transports ?? (defBleCard?.transports ? [...defBleCard.transports] : undefined),
            registerIds: needResetReg ? [...sec.registerIds, 'ble_auth_reset'] : sec.registerIds,
          };
        }
      }
      return sec;
    });
    const existingIds = new Set(merged.map((s) => s.id));
    let changed = merged.some((s, idx) => s !== config.quickSections![idx]);

    def.quickSections.forEach((sec, defIdx) => {
      if (existingIds.has(sec.id)) return;
      const registerIds = sec.registerIds.filter((id) => regIdSet.has(id));
      if (registerIds.length === 0) return;
      const kpiRegisterIds = sec.kpiRegisterIds?.filter((id) => regIdSet.has(id));
      const newSec = { ...sec, kpiRegisterIds, registerIds };

      // 尽量插在默认顺序中前一个已存在分区的后面
      let insertAt = merged.length;
      for (let i = defIdx - 1; i >= 0; i--) {
        const prevIdx = merged.findIndex((s) => s.id === def.quickSections![i].id);
        if (prevIdx !== -1) {
          insertAt = prevIdx + 1;
          break;
        }
      }
      merged.splice(insertAt, 0, newSec);
      existingIds.add(sec.id);
      changed = true;
    });

    if (changed) {
      next = { ...next, quickSections: merged };
    }
  }

  if (!config.quickActionIds && def.quickActionIds) {
    const matchedActions = def.quickActionIds.filter((id) => regIdSet.has(id));
    if (matchedActions.length > 0) {
      next = { ...next, quickActionIds: matchedActions };
    }
  }

  return next;
}

export function loadSavedProtocolConfig(): ProtocolConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return getDefaultProtocolConfig();
    }
    const parsed: unknown = JSON.parse(raw);
    const result = validateProtocolConfig(parsed);
    if (result.valid && result.config) {
      return mergeDefaultQuickMeta(result.config);
    }
  } catch {
    // Fallback to built-in config when localStorage is corrupted
  }
  return getDefaultProtocolConfig();
}

export function saveProtocolConfig(config: ProtocolConfig): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}
