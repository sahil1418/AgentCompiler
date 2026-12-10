import { AppError } from '../errors.js';
import { formatInr } from '../money.js';
import { isAtLeastAsStrict } from '../policy/merge.js';
import { DEFAULT_MODEL } from '../policy/platform.js';
import { getTool, toolsForDomain } from '../tools/registry.js';
import type { ConstraintDef, ConstraintValue } from '../tools/types.js';
import type { Answer, CompileDomain, CompilerCatalog, Defaulted, Question } from './types.js';

/** At most 5 questions per round (SPEC §4.1). */
export const MAX_QUESTIONS_PER_ROUND = 5;

export function buildCatalog(domain: CompileDomain): CompilerCatalog {
  return {
    domain,
    tools: toolsForDomain(domain).map((t) => ({
      name: t.name,
      description: t.description,
      effect: t.effect,
      constraints: Object.entries(t.constraints).map(([key, c]) => ({
        key,
        label: c.label,
        kind: c.kind,
        platform: c.platform,
      })),
    })),
  };
}

type Field = { tool: string; key: string; path: string; def: ConstraintDef };

const pathOf = (tool: string, key: string) => `tools.${tool}.constraints.${key}`;

/** Every constrainable field of the given tools, in tool order. Unknown tool names are skipped. */
export function fieldsOf(toolNames: readonly string[]): Field[] {
  const out: Field[] = [];
  for (const name of new Set(toolNames)) {
    const tool = getTool(name);
    if (!tool) continue;
    for (const [key, def] of Object.entries(tool.constraints)) {
      out.push({ tool: name, key, path: pathOf(name, key), def });
    }
  }
  return out;
}

const isMoney = (key: string) => key.endsWith('Paise');
const shown = (key: string, v: number) => (isMoney(key) ? formatInr(v) : String(v));

/** Fixed wording for the money questions in SPEC §7.3; other fields get a generic question from their label. */
function phrase(f: Field): { question: string; hint?: string } {
  if (f.path === 'tools.create_refund.constraints.maxAmountPaise' && f.def.kind === 'int') {
    return {
      question: 'What is the largest single refund the agent may issue?',
      hint: `The platform maximum is ${formatInr(f.def.platform)}.`,
    };
  }
  if (f.path === 'tools.create_refund.constraints.approvalAbovePaise' && f.def.kind === 'int') {
    return {
      question: 'Above what amount should a person approve the refund first?',
      hint: `The platform requires approval above ${formatInr(f.def.platform)}. You can choose a lower threshold, not a higher one.`,
    };
  }
  const hint =
    f.def.kind === 'int'
      ? `At most ${shown(f.key, f.def.platform)}.`
      : f.def.kind === 'set'
        ? `Choose from: ${f.def.platform.join(', ')}.`
        : undefined;
  return { question: `${f.def.label}?`, ...(hint ? { hint } : {}) };
}

/**
 * Gap check (SPEC §7.1 stage 2). Code decides, not the model: every `ask` field without a
 * builder-given value becomes a question; every `default` field without one gets the platform
 * default and is listed as defaulted.
 */
export function gapCheck(
  toolNames: readonly string[],
  given: ReadonlyMap<string, ConstraintValue>,
): { questions: Question[]; defaulted: Defaulted[] } {
  const questions: Question[] = [];
  const defaulted: Defaulted[] = [];
  for (const f of fieldsOf(toolNames)) {
    if (given.has(f.path)) continue;
    if (f.def.ifMissing === 'ask') {
      questions.push({ id: '', field: f.path, ...phrase(f) });
    } else {
      defaulted.push({ field: f.path, value: defaultOf(f.def), reason: 'Not specified; platform default.' });
    }
  }
  return {
    questions: questions.slice(0, MAX_QUESTIONS_PER_ROUND).map((q, i) => ({ ...q, id: `q${i + 1}` })),
    defaulted,
  };
}

function defaultOf(def: ConstraintDef): ConstraintValue {
  if (def.kind === 'bool') return def.platform;
  if (def.kind === 'set') return [...(def.default ?? def.platform)];
  return def.default ?? def.platform;
}

/**
 * Checks a builder's answer before it is stored: the field must be a constraint of a supported tool,
 * of the right kind, and at least as strict as the platform. A looser answer is refused with the
 * platform value, never clamped (CLAUDE.md invariant 3).
 */
export function checkAnswer(toolNames: readonly string[], a: Answer): void {
  const f = fieldsOf(toolNames).find((x) => x.path === a.field);
  if (!f) {
    throw new AppError('UNKNOWN_FIELD', `${a.field} is not a setting of this agent's tools.`, 400);
  }
  const kindOk =
    (f.def.kind === 'int' && typeof a.value === 'number') ||
    (f.def.kind === 'set' && Array.isArray(a.value)) ||
    (f.def.kind === 'bool' && typeof a.value === 'boolean');
  if (!kindOk) throw new AppError('INVALID_ANSWER', `${f.def.label} must be a ${f.def.kind}.`, 400);
  if (!isAtLeastAsStrict(f.def, a.value)) {
    const limit = f.def.kind === 'int' ? shown(f.key, f.def.platform) : JSON.stringify(f.def.platform);
    throw new AppError(
      'ANSWER_LOOSER_THAN_PLATFORM',
      `${f.def.label}: the platform limit is ${limit}; the agent can only be stricter.`,
      400,
    );
  }
}

/**
 * Stage 3 merge. The model writes the behaviour (name, purpose, instructions, tool list, limits,
 * style); code sets everything the platform decides: schema version, domain, trigger, the pinned
 * model, and every constraint value (builder-given, else the platform default). A constraint value the
 * model wrote is dropped, so the model can never set a money threshold (builder values always win).
 */
export function assembleSpec(
  domain: CompileDomain,
  modelSpec: Record<string, unknown>,
  given: ReadonlyMap<string, ConstraintValue>,
): Record<string, unknown> {
  const tools = Array.isArray(modelSpec.tools) ? modelSpec.tools : [];
  return {
    ...modelSpec,
    schemaVersion: 1,
    domain,
    trigger: { type: domain === 'customer_support' ? 'customer_message' : 'manual' },
    model: { provider: DEFAULT_MODEL.provider, id: DEFAULT_MODEL.id },
    tools: tools.map((entry: unknown) => {
      if (entry === null || typeof entry !== 'object' || !('name' in entry)) return entry;
      const name = (entry as { name: unknown }).name;
      if (typeof name !== 'string' || !getTool(name)) return entry; // left for validation to reject
      const constraints: Record<string, ConstraintValue> = {};
      for (const f of fieldsOf([name])) {
        constraints[f.key] = given.get(f.path) ?? defaultOf(f.def);
      }
      return Object.keys(constraints).length ? { name, constraints } : { name };
    }),
  };
}
