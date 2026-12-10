import { inr, type Spec } from './http.js';

/** Preset labels are written for the spec's authors; reviewers don't need the section reference. */
export function presetLabel(label: string): string {
  return label.replace(/SPEC §[\d.]+,\s*/g, '').replace(/\s*\(SPEC §[\d.]+\)/g, '');
}

/** The refund approval rule, from the spec's create_refund constraints; nothing invented if absent. */
export function approvalRule(spec: Spec): string {
  const refund = spec.tools.find((t) => t.name === 'create_refund');
  if (!refund) return 'No refund tool, so nothing needs approval.';
  const above = refund.constraints?.approvalAbovePaise;
  const max = refund.constraints?.maxAmountPaise;
  const parts: string[] = [];
  if (typeof above === 'number') parts.push(`Refunds above ${inr(above)} wait for an approver`);
  if (typeof max === 'number') parts.push(`refunds above ${inr(max)} are refused`);
  return parts.length ? `${parts.join('; ')}.` : 'Not set in the spec.';
}
