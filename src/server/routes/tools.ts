import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { allTools, toolJsonSchema } from '../../core/tools/registry.js';
import { requireUser } from '../auth/guards.js';

const query = z.object({ domain: z.enum(['customer_support', 'inventory']).optional() });

/** The tool catalog (SPEC §17): what the compiler and the builder UI can offer. Read from the registry. */
export function registerToolRoutes(app: FastifyInstance): void {
  app.get('/api/tools', async (req) => {
    requireUser(req);
    const { domain } = query.parse(req.query);
    return {
      tools: allTools()
        .filter((t) => !domain || t.domain === domain || t.domain === 'common')
        .map((t) => ({
          name: t.name,
          domain: t.domain,
          description: t.description,
          effect: t.effect,
          requires: t.requires ?? [],
          policyFrom: t.policyFrom ?? null,
          constraints: Object.entries(t.constraints).map(([key, c]) => ({
            key,
            kind: c.kind,
            label: c.label,
            platform: c.platform,
            ifMissing: c.ifMissing,
            default: 'default' in c ? (c.default ?? null) : null,
          })),
          argsSchema: toolJsonSchema(t),
        })),
    };
  });
}
