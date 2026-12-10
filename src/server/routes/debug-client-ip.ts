import type { FastifyInstance } from 'fastify';
import { clientLimitKey } from '../auth/client-ip.js';
import { visitorKey } from './demo.js';

/**
 * TEMPORARY (P7 proxy check, to be deleted right after): shows how the client IP is derived behind
 * Render's proxies, so TRUST_PROXY_HOPS can be set from evidence. Shows the caller only their own
 * request: the raw X-Forwarded-For chain, the socket address, the resulting req.ip, and the first
 * 8 hex characters of the salted demo visitor key. No database access.
 */
export function registerClientIpDebugRoute(app: FastifyInstance, salt: string): void {
  app.get('/api/debug/client-ip', async (req) => {
    const h = req.headers;
    const seen = {
      xForwardedFor: h['x-forwarded-for'] ?? null,
      socket: req.socket.remoteAddress ?? null,
      ip: req.ip,
      ips: req.ips ?? null,
      xRealIp: h['x-real-ip'] ?? null,
      cfConnectingIp: h['cf-connecting-ip'] ?? null,
      trueClientIp: h['true-client-ip'] ?? null,
      visitorKeyPrefix: visitorKey(salt, clientLimitKey(req.ip)).slice(0, 8),
    };
    req.log.info({ clientIpCheck: seen }, 'client ip check');
    return seen;
  });
}
