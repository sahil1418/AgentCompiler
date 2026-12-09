import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../src/core/auth/password.js';

describe('T-AUTH-03 scrypt hash and verify', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(await verifyPassword('wrong password', hash)).toBe(false);
  });

  it('stores the parameters in the hash (N = 2^14, r = 8, p = 5) and salts every hash', async () => {
    const a = await hashPassword('same');
    const b = await hashPassword('same');
    expect(a.startsWith('scrypt$16384$8$5$')).toBe(true);
    expect(a).not.toBe(b);
  });

  it('verifies a hash made with other parameters, so they can be raised later', async () => {
    const old = await hashPassword('pw', { N: 2 ** 12, r: 8, p: 1 });
    expect(await verifyPassword('pw', old)).toBe(true);
  });

  it('rejects malformed stored hashes instead of throwing', async () => {
    expect(await verifyPassword('pw', 'not-a-hash')).toBe(false);
    expect(await verifyPassword('pw', 'bcrypt$1$2$3$4$5')).toBe(false);
  });
});
