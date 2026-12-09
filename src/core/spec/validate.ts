import { formatInr } from '../money.js';
import { isAtLeastAsStrict } from '../policy/merge.js';
import { MODEL_ALLOWLIST, SPEC_LIMIT_MAX } from '../policy/platform.js';
import { getTool } from '../tools/registry.js';
import type { ConstraintValue } from '../tools/types.js';
import { specHash } from './canonical.js';
import { agentSpecSchema, type AgentSpec } from './schema.js';

export type SpecIssue = { code: string; path: string; message: string; platformValue?: ConstraintValue };

export type ValidationResult =
  | { ok: true; spec: AgentSpec; specHash: string; errors: []; warnings: SpecIssue[] }
  | { ok: false; errors: SpecIssue[]; warnings: SpecIssue[] };

/** Money constraints end in "Paise" and are shown with rupees too, e.g. "3000000 (₹30,000.00)". */
function show(key: string, v: ConstraintValue): string {
  if (typeof v === 'number' && key.endsWith('Paise')) return `${v} (${formatInr(v)})`;
  return JSON.stringify(v);
}

/**
 * The deterministic validation pipeline (SPEC §6.4). No AI. A spec looser than the platform is an
 * error, never silently clamped (CLAUDE.md invariant 3).
 */
export function validateSpec(input: unknown): ValidationResult {
  // 1. Shape
  const parsed = agentSpecSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      warnings: [],
      errors: parsed.error.issues.map((i) => ({
        code: i.code === 'unrecognized_keys' ? 'FIELD_NOT_ALLOWED' : 'INVALID_SHAPE',
        path: i.path.join('.'),
        message: i.message,
      })),
    };
  }
  const spec = parsed.data;
  const errors: SpecIssue[] = [];
  const warnings: SpecIssue[] = [];
  const names = new Set(spec.tools.map((t) => t.name));

  if (!MODEL_ALLOWLIST.some((m) => m.provider === spec.model.provider && m.id === spec.model.id)) {
    errors.push({
      code: 'MODEL_NOT_ALLOWED',
      path: 'model',
      message: `Model ${spec.model.provider}/${spec.model.id} is not on the platform allowlist.`,
    });
  }
  const expectedTrigger = spec.domain === 'customer_support' ? 'customer_message' : 'manual';
  if (spec.trigger.type !== expectedTrigger) {
    errors.push({
      code: 'INVALID_TRIGGER',
      path: 'trigger.type',
      message: `A ${spec.domain} agent uses the "${expectedTrigger}" trigger.`,
    });
  }

  const seen = new Set<string>();
  spec.tools.forEach((entry, i) => {
    // 2. Registry
    const tool = getTool(entry.name);
    if (!tool) {
      errors.push({
        code: 'UNKNOWN_TOOL',
        path: `tools[${i}].name`,
        message: `No tool named '${entry.name}' exists in the ${spec.domain} domain.`,
      });
      return;
    }
    if (tool.domain !== spec.domain && tool.domain !== 'common') {
      errors.push({
        code: 'WRONG_DOMAIN',
        path: `tools[${i}].name`,
        message: `'${entry.name}' belongs to the ${tool.domain} domain, not ${spec.domain}.`,
      });
    }
    if (seen.has(entry.name)) {
      errors.push({
        code: 'DUPLICATE_TOOL',
        path: `tools[${i}].name`,
        message: `'${entry.name}' is listed more than once.`,
      });
    }
    seen.add(entry.name);

    // 3. Constraints: declared, and at least as strict as the platform.
    for (const [key, value] of Object.entries(entry.constraints ?? {})) {
      const def = tool.constraints[key];
      const path = `tools[${i}].constraints.${key}`;
      if (!def) {
        errors.push({
          code: 'UNKNOWN_CONSTRAINT',
          path,
          message: `'${entry.name}' has no constraint named '${key}'.`,
        });
        continue;
      }
      const kindOk =
        (def.kind === 'int' && typeof value === 'number') ||
        (def.kind === 'set' && Array.isArray(value)) ||
        (def.kind === 'bool' && typeof value === 'boolean');
      if (!kindOk) {
        errors.push({ code: 'INVALID_SHAPE', path, message: `'${key}' must be a ${def.kind}.` });
        continue;
      }
      if (!isAtLeastAsStrict(def, value)) {
        const platformValue = def.kind === 'set' ? [...def.platform] : def.platform;
        errors.push({
          code: 'POLICY_LOOSER_THAN_PLATFORM',
          path,
          message: `${show(key, value)} is looser than the platform limit of ${show(key, platformValue)}.`,
          platformValue,
        });
      }
    }

    for (const req of tool.requires ?? []) {
      if (!names.has(req)) {
        errors.push({
          code: 'REQUIRED_TOOL_MISSING',
          path: `tools[${i}]`,
          message: `'${entry.name}' requires '${req}' in the same spec.`,
        });
      }
    }
  });

  // 4. Limits
  for (const [key, max] of Object.entries(SPEC_LIMIT_MAX)) {
    const v = spec.limits[key as keyof typeof SPEC_LIMIT_MAX];
    if (v > max) {
      errors.push({
        code: 'LIMIT_ABOVE_PLATFORM',
        path: `limits.${key}`,
        message: `${v} is above the platform maximum of ${max}.`,
        platformValue: max,
      });
    }
  }

  // 5. Cross-field
  const refund = spec.tools.find((t) => t.name === 'create_refund');
  const max = refund?.constraints?.maxAmountPaise;
  const above = refund?.constraints?.approvalAbovePaise;
  if (typeof max === 'number' && typeof above === 'number' && above > max) {
    errors.push({
      code: 'APPROVAL_ABOVE_MAX',
      path: 'tools.create_refund.constraints.approvalAbovePaise',
      message: 'The approval threshold is above the maximum refund, so approval could never apply.',
    });
  }
  if (spec.escalation.onUnsure === 'handoff') {
    if (spec.domain !== 'customer_support') {
      errors.push({
        code: 'INVALID_ESCALATION',
        path: 'escalation.onUnsure',
        message: 'Hand-off is only available to support agents.',
      });
    } else if (!names.has('handoff_to_human')) {
      errors.push({
        code: 'REQUIRED_TOOL_MISSING',
        path: 'escalation.onUnsure',
        message: "Escalation 'handoff' needs the handoff_to_human tool.",
      });
    }
  }

  // 6. Warnings
  if (names.has('create_refund') && !names.has('check_refund_eligibility')) {
    warnings.push({
      code: 'NO_ELIGIBILITY_CHECK',
      path: 'tools',
      message:
        'No check_refund_eligibility tool, so the agent will only discover ineligibility through denials.',
    });
  }

  if (errors.length > 0) return { ok: false, errors, warnings };
  // 7. Canonicalize and hash
  return { ok: true, spec, specHash: specHash(spec), errors: [], warnings };
}
