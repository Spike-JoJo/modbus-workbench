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
