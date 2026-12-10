import { isIPv6 } from 'node:net';

/**
 * The key for per-client limits (login attempts, demo creation). IPv4 is used as is. IPv6 is cut to
 * its /64 network: a phone or home network gets a whole /64 and rotates privacy addresses inside it,
 * so keying on the full address would let one visitor mint a new key at will.
 */
export function clientLimitKey(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!; // IPv4 written as IPv6; group 1 always exists when the regex matches
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}
