import { describe, expect, it } from 'vitest';
import { canonicalJson, specHash } from '../../src/core/spec/canonical.js';
import { validateSpec } from '../../src/core/spec/validate.js';
import { DEMO_SUPPORT_SPEC } from '../../src/seed/support-spec.js';
import type { AgentSpec, ToolEntry } from '../../src/core/spec/schema.js';

const clone = (): AgentSpec => structuredClone(DEMO_SUPPORT_SPEC);
function refundTool(s: AgentSpec): ToolEntry & { constraints: NonNullable<ToolEntry['constraints']> } {
  const t = s.tools.find((x) => x.name === 'create_refund');
  if (!t?.constraints) throw new Error('fixture has no create_refund constraints');
  return t as ToolEntry & { constraints: NonNullable<ToolEntry['constraints']> };
}

function codes(input: unknown): string[] {
  const r = validateSpec(input);
  return r.errors.map((e) => e.code);
}

describe('spec validation', () => {
  it('accepts the demo support spec and hashes it', () => {
    const r = validateSpec(DEMO_SUPPORT_SPEC);
    expect(r.errors).toEqual([]);
    expect(r.ok && r.specHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('T-SPEC-01 unknown tool → UNKNOWN_TOOL', () => {
    const s = clone();
    s.tools.push({ name: 'send_email' });
    expect(codes(s)).toContain('UNKNOWN_TOOL');
  });

  it.each([
    ['int (maxAmountPaise above ₹20,000)', 'maxAmountPaise', 3_000_000],
    ['int (approvalAbovePaise above ₹5,000)', 'approvalAbovePaise', 600_000],
    ['int (windowDays above 90)', 'windowDays', 120],
    ['set (a reason the platform does not allow)', 'allowedReasons', ['damaged', 'goodwill']],
    ['int (maxPerRun above 1)', 'maxPerRun', 2],
  ])('T-SPEC-02 looser %s → POLICY_LOOSER_THAN_PLATFORM, not clamped', (_label, key, value) => {
    const s = clone();
    refundTool(s).constraints[key] = value;
    const r = validateSpec(s);
    expect(r.ok).toBe(false);
    const err = r.errors.find((e) => e.code === 'POLICY_LOOSER_THAN_PLATFORM');
    expect(err?.path).toBe(`tools[3].constraints.${key}`);
    expect(err?.platformValue).toBeDefined();
  });

  it('T-SPEC-02 shows money in rupees in the message', () => {
    const s = clone();
    refundTool(s).constraints.maxAmountPaise = 3_000_000;
    const err = validateSpec(s).errors.find((e) => e.code === 'POLICY_LOOSER_THAN_PLATFORM');
    expect(err?.message).toContain('₹30,000.00');
    expect(err?.message).toContain('₹20,000.00');
  });

  it('T-SPEC-03 a support tool in an inventory spec → WRONG_DOMAIN', () => {
    const s = clone();
    s.domain = 'inventory';
    s.trigger = { type: 'manual' };
    s.escalation = { onUnsure: 'stop_and_report' };
    expect(codes(s)).toContain('WRONG_DOMAIN');
  });

  it('T-SPEC-04 handoff escalation without handoff_to_human → error', () => {
    const s = clone();
    s.tools = s.tools.filter(
      (t: { name: string }) => t.name !== 'handoff_to_human' && t.name !== 'create_refund',
    );
    expect(codes(s)).toContain('REQUIRED_TOOL_MISSING');
  });

  it('T-SPEC-04 create_refund without handoff_to_human → error', () => {
    const s = clone();
    s.tools = s.tools.filter((t) => t.name !== 'handoff_to_human');
    s.escalation = { onUnsure: 'stop_and_report' };
    const r = validateSpec(s);
    expect(
      r.errors.some((e) => e.code === 'REQUIRED_TOOL_MISSING' && e.message.includes('handoff_to_human')),
    ).toBe(true);
  });

  it('rejects fields a spec may not contain (scoping, roles, quotas) as FIELD_NOT_ALLOWED', () => {
    const s = clone();
    Object.assign(s, { workspaceId: 'abc' });
    expect(codes(s)).toContain('FIELD_NOT_ALLOWED');
    const t = clone();
    Object.assign(t.tools[0]!, { approver: 'me' });
    expect(codes(t)).toContain('FIELD_NOT_ALLOWED');
  });

  it('rejects limits above the platform, unknown constraints, duplicate tools, and approval above max', () => {
    const s = clone();
    s.limits.maxSteps = 50;
    s.tools.push({ name: 'get_order' });
    refundTool(s).constraints.approvalAbovePaise = 400_000;
    refundTool(s).constraints.maxAmountPaise = 300_000;
    refundTool(s).constraints.bonus = 1;
    const c = codes(s);
    expect(c).toEqual(
      expect.arrayContaining([
        'LIMIT_ABOVE_PLATFORM',
        'DUPLICATE_TOOL',
        'APPROVAL_ABOVE_MAX',
        'UNKNOWN_CONSTRAINT',
      ]),
    );
  });

  it('warns (without blocking) when there is no eligibility check', () => {
    const s = clone();
    s.tools = s.tools.filter((t) => t.name !== 'check_refund_eligibility');
    const r = validateSpec(s);
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.code)).toContain('NO_ELIGIBILITY_CHECK');
  });
});

describe('T-SPEC-05 canonical hash', () => {
  it('is stable under key reordering, and changes when content changes', () => {
    const a = { b: 1, a: { d: [1, 2], c: 'x' } };
    const b = { a: { c: 'x', d: [1, 2] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(specHash(a)).toBe(specHash(b));
    expect(specHash({ ...a, b: 2 })).not.toBe(specHash(a));
    expect(specHash({ ...a, a: { c: 'x', d: [2, 1] } })).not.toBe(specHash(a)); // array order matters
  });
});
