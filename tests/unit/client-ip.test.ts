import { describe, expect, it } from 'vitest';
import { clientLimitKey } from '../../src/server/auth/client-ip.js';

describe('clientLimitKey (per-client limits behind the proxy)', () => {
  it('keeps IPv4 as is, and unwraps IPv4-mapped IPv6', () => {
    expect(clientLimitKey('198.51.100.7')).toBe('198.51.100.7');
    expect(clientLimitKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
  });

  it('puts every address of one IPv6 /64 under one key, and other /64s under other keys', () => {
    const a = clientLimitKey('2001:db8:85a3:12::1');
    expect(a).toBe('2001:db8:85a3:12::/64');
    expect(clientLimitKey('2001:0db8:85a3:0012:aaaa:bbbb:cccc:dddd')).toBe(a);
    expect(clientLimitKey('2001:db8:85a3:13::1')).not.toBe(a);
    expect(clientLimitKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
  });
});
