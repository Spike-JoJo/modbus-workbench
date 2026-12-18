import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ADMIN_PASSCODE_HASH,
  getExpectedAdminHash,
  isLocalEnvironment,
  sha256Hex,
  sha256HexFallback,
  verifyAdminPasscode,
} from './accessControl';

describe('accessControl environment detection', () => {
  it('treats loopback hosts and dev mode as local environment', () => {
    expect(isLocalEnvironment({ hostname: 'localhost', search: '' }, false)).toBe(true);
    expect(isLocalEnvironment({ hostname: '127.0.0.1', search: '' }, false)).toBe(true);
    expect(isLocalEnvironment({ hostname: '[::1]', search: '' }, false)).toBe(true);
    expect(isLocalEnvironment({ hostname: '192.168.1.20', search: '' }, true)).toBe(true);
  });

  it('treats GitHub Pages and ?pages=1 preview as non-local environment', () => {
    expect(isLocalEnvironment({ hostname: 'example.github.io', search: '' }, false)).toBe(false);
    expect(isLocalEnvironment({ hostname: 'localhost', search: '?pages=1' }, true)).toBe(false);
    expect(isLocalEnvironment({ hostname: '127.0.0.1', search: '?foo=bar&pages=1' }, false)).toBe(false);
  });
});

describe('accessControl SHA-256 & passcode verification', () => {
  it('matches standard NIST SHA-256 vectors in both WebCrypto and pure-TS fallback', async () => {
    const emptyExpected = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const abcExpected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

    expect(await sha256Hex('')).toBe(emptyExpected);
    expect(sha256HexFallback(new TextEncoder().encode(''))).toBe(emptyExpected);
    expect(await sha256Hex('abc')).toBe(abcExpected);
    expect(sha256HexFallback(new TextEncoder().encode('abc'))).toBe(abcExpected);
    expect(sha256HexFallback(new TextEncoder().encode('aevac2026'))).toBe(DEFAULT_ADMIN_PASSCODE_HASH);
  });

  it('verifies default and custom admin passcodes accurately', async () => {
    expect(await verifyAdminPasscode('aevac2026')).toBe(true);
    expect(await verifyAdminPasscode('wrong-pass')).toBe(false);
    expect(await verifyAdminPasscode('')).toBe(false);

    const customHash = await sha256Hex('my-secret-pin');
    expect(await verifyAdminPasscode('my-secret-pin', customHash.toUpperCase())).toBe(true);
    expect(await verifyAdminPasscode('aevac2026', customHash)).toBe(false);
  });

  it('falls back to default hash when custom hash is empty or malformed', () => {
    expect(getExpectedAdminHash('')).toBe(DEFAULT_ADMIN_PASSCODE_HASH);
    expect(getExpectedAdminHash('not-a-valid-sha256')).toBe(DEFAULT_ADMIN_PASSCODE_HASH);
    const valid = 'a'.repeat(64);
    expect(getExpectedAdminHash(valid)).toBe(valid);
  });
});
