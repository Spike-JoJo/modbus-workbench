import rawDefaultConfig from './aevac-rtx5.modbus.json';
import type { ProtocolConfig } from '../types/protocol';
import { validateProtocolConfig } from './schemaValidator';

export const STORAGE_KEY = 'modbus_workbench_protocol_config_v1';

export function getDefaultProtocolConfig(): ProtocolConfig {
  return structuredClone(rawDefaultConfig as ProtocolConfig);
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
      return result.config;
    }
  } catch {
    // Fallback to built-in config when localStorage is corrupted
  }
  return getDefaultProtocolConfig();
}

export function saveProtocolConfig(config: ProtocolConfig): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}
