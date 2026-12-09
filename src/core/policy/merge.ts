import type { AnyTool, ConstraintDef, ConstraintValue, EffectivePolicy } from '../tools/types.js';

/**
 * Strictest-of merge (SPEC §9.2, CLAUDE.md invariant 3). Recomputed on every tool call from the
 * CURRENT platform values, so a later tightening binds old versions, and a spec value that is somehow
 * looser (e.g. inserted directly into the DB) is still held to the platform value at runtime.
 */
export function strictestOf(def: ConstraintDef, agent: ConstraintValue | undefined): ConstraintValue {
  switch (def.kind) {
    case 'int': {
      const a = typeof agent === 'number' ? agent : (def.default ?? def.platform);
      return Math.min(def.platform, a);
    }
    case 'set': {
      const a = Array.isArray(agent) ? agent : [...(def.default ?? def.platform)];
      return def.platform.filter((v) => a.includes(v));
    }
    case 'bool':
      return def.platform || agent === true;
  }
}

export function effectivePolicy(
  tool: AnyTool,
  specConstraints: Record<string, ConstraintValue> | undefined,
): EffectivePolicy {
  const out: EffectivePolicy = {};
  for (const [key, def] of Object.entries(tool.constraints)) {
    out[key] = strictestOf(def, specConstraints?.[key]);
  }
  return out;
}

/** True if the agent's value is at least as strict as the platform's (compile-time check, §6.4 step 3). */
export function isAtLeastAsStrict(def: ConstraintDef, agent: ConstraintValue): boolean {
  switch (def.kind) {
    case 'int':
      return typeof agent === 'number' && agent <= def.platform;
    case 'set':
      return Array.isArray(agent) && agent.every((v) => def.platform.includes(v));
    case 'bool':
      return typeof agent === 'boolean' && (agent || !def.platform);
  }
}

/** Typed accessors for an effective policy, so handlers don't cast. */
export function policyInt(p: EffectivePolicy, key: string): number {
  const v = p[key];
  if (typeof v !== 'number') throw new Error(`policy ${key} is not a number`);
  return v;
}
export function policySet(p: EffectivePolicy, key: string): string[] {
  const v = p[key];
  if (!Array.isArray(v)) throw new Error(`policy ${key} is not a set`);
  return v;
}
