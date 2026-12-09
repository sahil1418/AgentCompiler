import type { z } from 'zod';
import type { Db } from '../../db/client.js';

/** What a tool may do with the database: the transaction it runs inside (SPEC §8.1). */
export type Tx = Pick<Db, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;

export type Domain = 'customer_support' | 'inventory' | 'common';

/** A constraint a spec may tighten (never loosen). SPEC §8.1, merge rules §9.2. */
export type ConstraintDef =
  | {
      kind: 'int';
      stricter: 'lower';
      platform: number;
      ifMissing: 'ask' | 'default';
      default?: number;
      label: string;
    }
  | {
      kind: 'set';
      stricter: 'subset';
      platform: readonly string[];
      ifMissing: 'ask' | 'default';
      default?: readonly string[];
      label: string;
    }
  | { kind: 'bool'; stricter: 'true'; platform: boolean; ifMissing: 'default'; label: string };

export type ConstraintValue = number | string[] | boolean;
export type EffectivePolicy = Record<string, ConstraintValue>;

/**
 * Everything a handler knows about who it acts for. workspaceId and customerId come from the run,
 * never from LLM arguments (CLAUDE.md invariant 2).
 */
export type ToolContext = {
  db: Tx;
  workspaceId: string;
  customerId: string | null;
  /** The support conversation this run answers, if any. Also from the run, never from the model. */
  conversationId: string | null;
  runId: string;
  toolCallId: string;
  /** 'tc:<run_id>:<step_index>', for retries within a run (SPEC §8.2.1 rule 5). */
  idempotencyKey: string;
};

/** Result of a recheck (preview or in-transaction). A denial goes back to the model as a tool error. */
export type PolicyDecision =
  | { kind: 'allow'; needsApproval: boolean; summary: string; amountPaise?: number }
  | { kind: 'deny'; code: string; reason: string };

export type ToolDefinition<Args, Result> = {
  name: string;
  domain: Domain;
  description: string;
  effect: 'read' | 'write';
  args: z.ZodType<Args>;
  result: z.ZodType<Result>;
  constraints: Record<string, ConstraintDef>;
  /** Use another tool's effective policy (check_refund_eligibility applies create_refund's rules). */
  policyFrom?: string;
  /** Other tools the spec must include when it includes this one (validation step 5). */
  requires?: string[];
  retry: { maxAttempts: number };
  /**
   * Data-dependent checks. Called once as a read-only preview (no locks) and again INSIDE the write
   * transaction with lock = true, which locks the rows it reads (SPEC §9.5 steps 5, 7 and 8).
   */
  recheck?: (
    ctx: ToolContext,
    args: Args,
    policy: EffectivePolicy,
    opts: { lock: boolean },
  ) => Promise<PolicyDecision>;
  handler: (ctx: ToolContext, args: Args, policy: EffectivePolicy) => Promise<Result>;
};

/** A tool with its argument types erased, so tools of different shapes fit in one registry. */
export type AnyTool = Omit<ToolDefinition<unknown, unknown>, 'args' | 'result'> & {
  args: z.ZodType<unknown>;
  result: z.ZodType<unknown>;
};

/** Erases the generic types. The wrappers re-parse the arguments, so a handler only ever sees valid args. */
export function defineTool<Args, Result>(def: ToolDefinition<Args, Result>): AnyTool {
  return {
    ...def,
    recheck: def.recheck
      ? (ctx, args, policy, opts) => def.recheck!(ctx, def.args.parse(args), policy, opts)
      : undefined,
    handler: (ctx, args, policy) => def.handler(ctx, def.args.parse(args), policy),
  };
}
