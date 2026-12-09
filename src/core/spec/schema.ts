import { z } from 'zod';

/**
 * The agent spec (SPEC §6). Shape only: `.strict()` everywhere, so fields a spec may not contain
 * (audit, roles, approvers, scoping, quotas, retries, idempotency) are rejected as unknown keys.
 * Registry, policy and cross-field rules are checked in validate.ts.
 */
const constraintValue = z.union([z.number().int().min(0), z.array(z.string().min(1)).max(20), z.boolean()]);

export const toolEntrySchema = z
  .object({
    name: z.string().min(1).max(64),
    constraints: z.record(z.string(), constraintValue).optional(),
  })
  .strict();

export const agentSpecSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().trim().min(1).max(80),
    domain: z.enum(['customer_support', 'inventory']),
    purpose: z.string().trim().min(1).max(500),
    model: z.object({ provider: z.string().min(1), id: z.string().min(1) }).strict(),
    instructions: z.array(z.string().trim().min(1).max(500)).min(1).max(30),
    trigger: z.object({ type: z.enum(['customer_message', 'manual']) }).strict(),
    tools: z.array(toolEntrySchema).min(1).max(20),
    limits: z
      .object({
        maxSteps: z.number().int().min(1),
        maxToolCalls: z.number().int().min(1),
        maxRunSeconds: z.number().int().min(10),
      })
      .strict(),
    escalation: z
      .object({
        onUnsure: z.enum(['handoff', 'stop_and_report']),
        handoffMessage: z.string().trim().min(1).max(300).optional(),
      })
      .strict(),
    style: z
      .object({
        tone: z.string().trim().min(1).max(40),
        language: z.string().trim().min(2).max(10),
        maxReplySentences: z.number().int().min(1).max(20),
      })
      .strict(),
  })
  .strict();

export type AgentSpec = z.infer<typeof agentSpecSchema>;
export type ToolEntry = z.infer<typeof toolEntrySchema>;
