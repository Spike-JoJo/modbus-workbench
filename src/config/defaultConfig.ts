import rawDefaultConfig from './aevac-rtx5.modbus.json';
import type { ProtocolConfig } from '../types/protocol';
import { validateProtocolConfig } from './schemaValidator';

export const STORAGE_KEY = 'modbus_workbench_protocol_config_v1';

export function getDefaultProtocolConfig(): ProtocolConfig {
  return structuredClone(rawDefaultConfig as ProtocolConfig);
}

function mergeDefaultQuickMeta(config: ProtocolConfig): ProtocolConfig {
  const def = rawDefaultConfig as ProtocolConfig;
  const regIdSet = new Set(config.registers.map((r) => r.id));

  let next = config;

  // 兼容旧缓存：将内置 p056_rssi 从 uint16 修正为有符号 int16（兼容 4G/WiFi RSSI）
  const defRssi = def.registers.find((r) => r.id === 'p056_rssi');
  if (defRssi) {
    let regPatched = false;
    const patchedRegs = next.registers.map((r) => {
      if (r.id === 'p056_rssi' && r.address === defRssi.address && r.dataType === 'uint16') {
        regPatched = true;
        return {
          ...r,
          name: defRssi.name,
          dataType: defRssi.dataType,
          description: defRssi.description,
        };
      }
      return r;
    });
    if (regPatched) {
      next = { ...next, registers: patchedRegs };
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
