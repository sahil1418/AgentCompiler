import { effectivePolicy } from '../../policy/merge.js';
import { PLATFORM_LIMITS } from '../../policy/platform.js';
import type { AgentSpec } from '../../spec/schema.js';
import { getTool } from '../../tools/registry.js';
import type { AnyTool, EffectivePolicy, PolicyDecision, ToolContext } from '../../tools/types.js';

/**
 * Gateway steps 1–5 (SPEC §9.5): the checks that depend only on the spec, the arguments and the run's
 * counters. They run before the write transaction. Data-dependent checks are repeated inside it.
 */
export type ProposedCall = { name: string; args: unknown };

export type RunCounters = {
  stepCount: number;
  toolCallCount: number;
  activeMs: number;
  outputTokens: number;
  /** Successful calls of this same tool earlier in the run (for maxPerRun). */
  sameToolSucceeded: number;
};

export type Denial = { kind: 'deny'; code: string; reason: string };
export type StaticOk = { kind: 'ok'; tool: AnyTool; args: unknown; policy: EffectivePolicy };

/** Effective run limits: the spec's value, but never above the current platform value. */
export function effectiveLimits(spec: AgentSpec) {
  return {
    maxSteps: Math.min(spec.limits.maxSteps, PLATFORM_LIMITS.maxSteps),
    maxToolCalls: Math.min(spec.limits.maxToolCalls, PLATFORM_LIMITS.maxToolCalls),
    maxRunMs: Math.min(spec.limits.maxRunSeconds, PLATFORM_LIMITS.maxRunSeconds) * 1000,
    maxOutputTokens: PLATFORM_LIMITS.maxOutputTokensPerRun,
  };
}

/** Effective policy for a tool, recomputed from the current platform values on every call (§9.2). */
export function policyFor(spec: AgentSpec, tool: AnyTool): EffectivePolicy {
  const source = tool.policyFrom ? (getTool(tool.policyFrom) ?? tool) : tool;
  const entry = spec.tools.find((t) => t.name === source.name);
  return effectivePolicy(source, entry?.constraints);
}

export function staticCheck(spec: AgentSpec, call: ProposedCall, counters: RunCounters): Denial | StaticOk {
  // 1. Tool allowed by this version's spec, and known to the registry.
  const tool = getTool(call.name);
  if (!tool || !spec.tools.some((t) => t.name === call.name)) {
    return {
      kind: 'deny',
      code: 'TOOL_NOT_ALLOWED',
      reason: `The tool '${call.name}' is not available to this agent.`,
    };
  }

  // 2. Arguments valid against the registry schema (unknown keys, e.g. an "amount", are rejected).
  const parsed = tool.args.safeParse(call.args);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`)
      .join('; ');
    return { kind: 'deny', code: 'INVALID_ARGS', reason: `Invalid arguments for ${call.name}: ${detail}` };
  }

  // 3. Run limits.
  const limits = effectiveLimits(spec);
  if (counters.toolCallCount >= limits.maxToolCalls) {
    return { kind: 'deny', code: 'LIMIT_REACHED', reason: 'This run has used all of its tool calls.' };
  }
  if (counters.stepCount >= limits.maxSteps) {
    return { kind: 'deny', code: 'LIMIT_REACHED', reason: 'This run has used all of its steps.' };
  }
  if (counters.activeMs >= limits.maxRunMs) {
    return { kind: 'deny', code: 'LIMIT_REACHED', reason: 'This run has used all of its time.' };
  }
  if (counters.outputTokens >= limits.maxOutputTokens) {
    return { kind: 'deny', code: 'LIMIT_REACHED', reason: 'This run has used all of its output tokens.' };
  }

  // 4. Effective policy (strictest of platform and spec).
  const policy = policyFor(spec, tool);
  const maxPerRun = policy.maxPerRun;
  if (typeof maxPerRun === 'number' && counters.sameToolSucceeded >= maxPerRun) {
    return {
      kind: 'deny',
      code: 'LIMIT_REACHED',
      reason: `${call.name} can be used at most ${maxPerRun} time(s) per run.`,
    };
  }
  return { kind: 'ok', tool, args: parsed.data, policy };
}

/**
 * Step 5: a read-only preview of the data checks, to decide whether an approval is needed.
 * A preview never authorizes anything; the same checks run again on locked rows before any write.
 */
export async function preview(ctx: ToolContext, checked: StaticOk): Promise<PolicyDecision> {
  if (!checked.tool.recheck) return { kind: 'allow', needsApproval: false, summary: checked.tool.name };
  return checked.tool.recheck(ctx, checked.args, checked.policy, { lock: false });
}
