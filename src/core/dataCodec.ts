import type { ByteOrder, RegisterDef } from '../types/protocol';

function regsToOrderedBytes(regs: number[], byteOrder: ByteOrder = 'ABCD'): Uint8Array {
  const bytes = new Uint8Array(regs.length * 2);
  if (regs.length === 2) {
    const a = (regs[0] >>> 8) & 0xff;
    const b = regs[0] & 0xff;
    const c = (regs[1] >>> 8) & 0xff;
    const d = regs[1] & 0xff;
    switch (byteOrder) {
      case 'ABCD':
        bytes.set([a, b, c, d]);
        break;
      case 'CDAB':
        bytes.set([c, d, a, b]);
        break;
      case 'BADC':
        bytes.set([b, a, d, c]);
        break;
      case 'DCBA':
        bytes.set([d, c, b, a]);
        break;
    }
    return bytes;
  }

  for (let i = 0; i < regs.length; i++) {
    bytes[i * 2] = (regs[i] >>> 8) & 0xff;
    bytes[i * 2 + 1] = regs[i] & 0xff;
  }
  return bytes;
}

function orderedBytesToRegs(bytes: Uint8Array, byteOrder: ByteOrder = 'ABCD'): number[] {
  if (bytes.length === 4) {
    const [b0, b1, b2, b3] = bytes;
    switch (byteOrder) {
      case 'ABCD':
        return [(b0 << 8) | b1, (b2 << 8) | b3];
      case 'CDAB':
        return [(b2 << 8) | b3, (b0 << 8) | b1];
      case 'BADC':
        return [(b1 << 8) | b0, (b3 << 8) | b2];
      case 'DCBA':
        return [(b3 << 8) | b2, (b1 << 8) | b0];
    }
  }

  const regs: number[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    regs.push(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0));
  }
  return regs;
}

function formatScaledNumber(raw: number, scale?: number): string {
  if (!scale || scale === 1) return String(raw);
  const decimals = Math.max(0, Math.min(6, Math.ceil(-Math.log10(Math.abs(scale)))));
  return (raw * scale).toFixed(decimals);
}

export interface DecodedValue {
  displayValue: string;
  editValue: string;
  rawHex: string;
}

export function decodeRegisterValue(def: RegisterDef, regs: number[]): DecodedValue {
  const rawHex = regs.map((r) => `0x${(r & 0xffff).toString(16).padStart(4, '0').toUpperCase()}`).join(' ');
  const order = def.byteOrder ?? 'ABCD';
  const unitSuffix = def.unit ? ` ${def.unit}` : '';

  switch (def.dataType) {
    case 'uint16': {
      const raw = (regs[0] ?? 0) & 0xffff;
      const enumLabel = def.enumMap?.[String(raw)];
      const numStr = formatScaledNumber(raw, def.scale);
      return {
        rawHex,
        editValue: numStr,
        displayValue: enumLabel ? `${numStr} (${enumLabel})` : `${numStr}${unitSuffix}`,
      };
    }

    case 'int16': {
      const u = (regs[0] ?? 0) & 0xffff;
      const raw = u >= 0x8000 ? u - 0x10000 : u;
      const numStr = formatScaledNumber(raw, def.scale);
      return {
        rawHex,
        editValue: numStr,
        displayValue: `${numStr}${unitSuffix}`,
      };
    }

    case 'uint32': {
      const bytes = regsToOrderedBytes(regs.slice(0, 2), order);
      const dv = new DataView(bytes.buffer);
      const raw = dv.getUint32(0, false);
      const numStr = formatScaledNumber(raw, def.scale);
      return {
        rawHex,
        editValue: numStr,
        displayValue: `${numStr}${unitSuffix}`,
      };
    }

    case 'int32': {
      const bytes = regsToOrderedBytes(regs.slice(0, 2), order);
      const dv = new DataView(bytes.buffer);
      const raw = dv.getInt32(0, false);
      const numStr = formatScaledNumber(raw, def.scale);
      return {
        rawHex,
        editValue: numStr,
        displayValue: `${numStr}${unitSuffix}`,
      };
    }

    case 'uint64': {
      let val = 0n;
      for (let i = 0; i < Math.min(4, regs.length); i++) {
        val = (val << 16n) | BigInt((regs[i] ?? 0) & 0xffff);
      }
      const str = val.toString();
      return {
        rawHex,
        editValue: str,
        displayValue: `${str}${unitSuffix}`,
      };
    }

    case 'float32': {
      const bytes = regsToOrderedBytes(regs.slice(0, 2), order);
      const dv = new DataView(bytes.buffer);
      const f = dv.getFloat32(0, false);
      const str = Number.isFinite(f) ? Number(f.toPrecision(7)).toString() : String(f);
      return {
        rawHex,
        editValue: str,
        displayValue: `${str}${unitSuffix}`,
      };
    }

    case 'string': {
      const chars: number[] = [];
      for (const r of regs) {
        const hi = (r >>> 8) & 0xff;
        const lo = r & 0xff;
        if (hi === 0) break;
        chars.push(hi);
        if (lo === 0) break;
        chars.push(lo);
      }
      const str = new TextDecoder().decode(new Uint8Array(chars));
      return {
        rawHex,
        editValue: str,
        displayValue: str || '(空)',
      };
    }

    case 'ipv4': {
      const r0 = regs[0] ?? 0;
      const r1 = regs[1] ?? 0;
      const ip = `${(r0 >>> 8) & 0xff}.${r0 & 0xff}.${(r1 >>> 8) & 0xff}.${r1 & 0xff}`;
      return { rawHex, editValue: ip, displayValue: ip };
    }

    case 'mac': {
      const parts: string[] = [];
      for (let i = 0; i < 3; i++) {
        const r = regs[i] ?? 0;
        parts.push(((r >>> 8) & 0xff).toString(16).padStart(2, '0').toUpperCase());
        parts.push((r & 0xff).toString(16).padStart(2, '0').toUpperCase());
      }
      const mac = parts.join(':');
      return { rawHex, editValue: mac, displayValue: mac };
    }

    case 'bitmask': {
      const val = (regs[0] ?? 0) & 0xffff;
      const active: string[] = [];
      if (def.bitMap) {
        for (const [bitKey, label] of Object.entries(def.bitMap)) {
          const bit = Number(bitKey);
          if (!Number.isNaN(bit) && ((val >>> bit) & 1) === 1) {
            active.push(label);
          }
        }
      }
      const hexStr = `0x${val.toString(16).padStart(4, '0').toUpperCase()}`;
      return {
        rawHex,
        editValue: hexStr,
        displayValue: active.length > 0 ? `${hexStr} [${active.join(', ')}]` : `${hexStr} (正常/无置位)`,
      };
    }

    case 'datetime_packed': {
      const r0 = regs[0] ?? 0;
      const r1 = regs[1] ?? 0;
      const r2 = regs[2] ?? 0;
      const yr = 2000 + ((r0 >>> 8) & 0xff);
      const mo = String(r0 & 0xff).padStart(2, '0');
      const dy = String((r1 >>> 8) & 0xff).padStart(2, '0');
      const hr = String(r1 & 0xff).padStart(2, '0');
      const mi = String((r2 >>> 8) & 0xff).padStart(2, '0');
      const sc = String(r2 & 0xff).padStart(2, '0');
      const dt = `${yr}-${mo}-${dy} ${hr}:${mi}:${sc}`;
      return { rawHex, editValue: dt, displayValue: dt };
    }

    case 'trigger': {
      const val = (regs[0] ?? 0) & 0xffff;
      const triggerVal = def.triggerValue ?? 0xff00;
      return {
        rawHex,
        editValue: `0x${triggerVal.toString(16).toUpperCase()}`,
        displayValue: `当前 0x${val.toString(16).padStart(4, '0').toUpperCase()}`,
      };
    }

    case 'hex':
    default: {
      return { rawHex, editValue: rawHex, displayValue: rawHex };
    }
  }
}

export function encodeRegisterValue(def: RegisterDef, input: string): number[] {
  const trimmed = input.trim();
  const order = def.byteOrder ?? 'ABCD';
  const scale = def.scale ?? 1;

  switch (def.dataType) {
    case 'uint16': {
      const num = trimmed.startsWith('0x') || trimmed.startsWith('0X')
        ? parseInt(trimmed, 16)
        : Number(trimmed);
      if (Number.isNaN(num)) throw new Error('请输入有效数字');
      const raw = Math.round(num / scale);
      if (raw < 0 || raw > 0xffff) throw new Error('uint16 原始值超出 0–65535 范围');
      return [raw & 0xffff];
    }

    case 'int16': {
      const num = Number(trimmed);
      if (Number.isNaN(num)) throw new Error('请输入有效整数');
      const raw = Math.round(num / scale);
      if (raw < -32768 || raw > 32767) throw new Error('int16 原始值超出 -32768–32767 范围');
      return [raw & 0xffff];
    }

    case 'uint32': {
      const num = Number(trimmed);
      if (Number.isNaN(num)) throw new Error('请输入有效无符号整数');
      const raw = Math.round(num / scale);
      if (raw < 0 || raw > 0xffffffff) throw new Error('uint32 原始值超出范围');
      const buf = new Uint8Array(4);
      new DataView(buf.buffer).setUint32(0, raw >>> 0, false);
      return orderedBytesToRegs(buf, order);
    }

    case 'int32': {
      const num = Number(trimmed);
      if (Number.isNaN(num)) throw new Error('请输入有效整数');
      const raw = Math.round(num / scale);
      if (raw < -2147483648 || raw > 2147483647) throw new Error('int32 原始值超出范围');
      const buf = new Uint8Array(4);
      new DataView(buf.buffer).setInt32(0, raw | 0, false);
      return orderedBytesToRegs(buf, order);
    }

    case 'uint64': {
      const val = BigInt(trimmed);
      if (val < 0n) throw new Error('uint64 不能为负数');
      return [
        Number((val >> 48n) & 0xffffn),
        Number((val >> 32n) & 0xffffn),
        Number((val >> 16n) & 0xffffn),
        Number(val & 0xffffn),
      ];
    }

    case 'float32': {
      const f = Number(trimmed);
      if (Number.isNaN(f)) throw new Error('请输入有效浮点数');
      const buf = new Uint8Array(4);
      new DataView(buf.buffer).setFloat32(0, f, false);
      return orderedBytesToRegs(buf, order);
    }

    case 'string': {
      const encoded = new TextEncoder().encode(input);
      const maxBytes = def.length * 2;
      const regs: number[] = [];
      for (let i = 0; i < def.length; i++) {
        const hi = i * 2 < Math.min(encoded.length, maxBytes) ? encoded[i * 2] : 0;
        const lo = i * 2 + 1 < Math.min(encoded.length, maxBytes) ? encoded[i * 2 + 1] : 0;
        regs.push((hi << 8) | lo);
      }
      return regs;
    }

    case 'ipv4': {
      const parts = trimmed.split('.').map((p) => Number(p));
      if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        throw new Error('IPv4 格式错误，示例：192.168.1.100');
      }
      return [(parts[0] << 8) | parts[1], (parts[2] << 8) | parts[3]];
    }

    case 'mac': {
      const parts = trimmed.split(/[:-]/).map((p) => parseInt(p, 16));
      if (parts.length !== 6 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
        throw new Error('MAC 格式错误，示例：02:11:22:33:44:55');
      }
      return [
        (parts[0] << 8) | parts[1],
        (parts[2] << 8) | parts[3],
        (parts[4] << 8) | parts[5],
      ];
    }

    case 'datetime_packed': {
      const m = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})$/);
      if (!m) {
        throw new Error('时间格式错误，需为 YYYY-MM-DD HH:mm:ss');
      }
      const yr = Number(m[1]) % 100;
      const mo = Number(m[2]);
      const dy = Number(m[3]);
      const hr = Number(m[4]);
      const mi = Number(m[5]);
      const sc = Number(m[6]);
      return [((yr & 0xff) << 8) | (mo & 0xff), ((dy & 0xff) << 8) | (hr & 0xff), ((mi & 0xff) << 8) | (sc & 0xff)];
    }

    case 'trigger': {
      if (!trimmed) {
        return [(def.triggerValue ?? 0xff00) & 0xffff];
      }
      const num = trimmed.startsWith('0x') || trimmed.startsWith('0X')
        ? parseInt(trimmed, 16)
        : Number(trimmed);
      if (Number.isNaN(num)) throw new Error('无效触发值');
      return [num & 0xffff];
    }

    case 'bitmask':
    case 'hex':
    default: {
      const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
      const regs = tokens.map((t) => {
        const v = parseInt(t.replace(/^0x/i, ''), 16);
        if (Number.isNaN(v) || v < 0 || v > 0xffff) throw new Error(`无效十六进制值: ${t}`);
        return v;
      });
      if (regs.length === 0) throw new Error('请输入十六进制值');
      return regs;
    }
  }
}
