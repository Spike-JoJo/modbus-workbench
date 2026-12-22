/**
 * 纯 TypeScript RFC 1321 MD5 实现（Web Crypto API 不支持 MD5）。
 * 用于匹配主板 serial_update.c 的固件文件名校验：取 MD5 前 4 字节（8 位大写十六进制）。
 */

const SHIFT_AMOUNTS = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

const K_TABLE = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

function rotl32(value: number, shift: number): number {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

export function md5Bytes(input: Uint8Array): Uint8Array {
  const originalByteLen = input.length;
  const totalPaddedLen = (((originalByteLen + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(totalPaddedLen);
  buffer.set(input, 0);
  buffer[originalByteLen] = 0x80;

  const view = new DataView(buffer.buffer);
  const bitLenLow = (originalByteLen * 8) >>> 0;
  const bitLenHigh = Math.floor((originalByteLen * 8) / 0x100000000) >>> 0;
  view.setUint32(totalPaddedLen - 8, bitLenLow, true);
  view.setUint32(totalPaddedLen - 4, bitLenHigh, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const words = new Uint32Array(16);

  for (let offset = 0; offset < totalPaddedLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      words[j] = view.getUint32(offset + j * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = ((b & c) | (~b & d)) >>> 0;
        g = i;
      } else if (i < 32) {
        f = ((d & b) | (~d & c)) >>> 0;
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = (b ^ c ^ d) >>> 0;
        g = (3 * i + 5) & 15;
      } else {
        f = (c ^ (b | ~d)) >>> 0;
        g = (7 * i) & 15;
      }

      const nextD = d;
      d = c;
      c = b;
      const sum = (a + f + K_TABLE[i] + words[g]) >>> 0;
      b = (b + rotl32(sum, SHIFT_AMOUNTS[i])) >>> 0;
      a = nextD;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const digest = new Uint8Array(16);
  const outView = new DataView(digest.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return digest;
}

export function md5Hex(input: Uint8Array): string {
  const bytes = md5Bytes(input);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex.toUpperCase();
}

export interface FormattedYmodemName {
  wireName: string;
  md5Prefix8: string;
  alreadyMatched: boolean;
  truncated: boolean;
}

const utf8Encoder = new TextEncoder();

function truncateUtf8ToBytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Encoder.encode(str).length <= maxBytes) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const chLen = utf8Encoder.encode(ch).length;
    if (used + chLen > maxBytes) break;
    out += ch;
    used += chLen;
  }
  return out;
}

/**
 * 构造用于 YMODEM Packet 0 的传输文件名。
 * 主板 serial_update.c 会用 MD5 前 4 字节的大写十六进制串 (8 字符) 执行 strstr(s_fileName, strbuf)。
 * 当开启 autoAppendMd5 且原文件名尚未包含该 8 位大写串时，自动追加 `_<MD58>`（保留扩展名）。
 */
export function formatYmodemFileNameWithMd5(
  originalName: string,
  md5UpperHex: string,
  autoAppendMd5: boolean,
  maxBytes = 120
): FormattedYmodemName {
  const md5Prefix8 = md5UpperHex.slice(0, 8).toUpperCase();
  const baseName = originalName
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  const safeName = baseName && baseName.length > 0 ? baseName : 'firmware.bin';
  const alreadyMatched = safeName.includes(md5Prefix8);

  if (!autoAppendMd5 || alreadyMatched) {
    const clamped = truncateUtf8ToBytes(safeName, maxBytes);
    return {
      wireName: clamped || 'firmware.bin',
      md5Prefix8,
      alreadyMatched,
      truncated: clamped !== safeName,
    };
  }

  const dotIdx = safeName.lastIndexOf('.');
  const hasExt = dotIdx > 0 && dotIdx < safeName.length - 1;
  const stem = hasExt ? safeName.slice(0, dotIdx) : safeName;
  const ext = hasExt ? safeName.slice(dotIdx) : '';
  const suffix = `_${md5Prefix8}${ext}`;
  const suffixBytes = utf8Encoder.encode(suffix).length;

  let wireName: string;
  let truncated = false;
  if (suffixBytes >= maxBytes) {
    wireName = truncateUtf8ToBytes(`${md5Prefix8}${ext}`, maxBytes);
    truncated = true;
  } else {
    const maxStemBytes = maxBytes - suffixBytes;
    const clampedStem = truncateUtf8ToBytes(stem, maxStemBytes);
    truncated = clampedStem !== stem;
    wireName = `${clampedStem}${suffix}`;
  }

  return {
    wireName,
    md5Prefix8,
    alreadyMatched: false,
    truncated,
  };
}
