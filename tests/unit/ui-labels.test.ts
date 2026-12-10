import { describe, expect, it } from 'vitest';
import type { Spec } from '../../src/web/http.js';
import { approvalRule, presetLabel } from '../../src/web/labels.js';

const spec = (constraints?: Record<string, number>): Spec =>
  ({
    tools: [{ name: 'get_order' }, ...(constraints ? [{ name: 'create_refund', constraints }] : [])],
  }) as Spec;

describe('UI round 2 labels: shown only from existing data', () => {
  it('drops the SPEC section reference from preset labels', () => {
    expect(presetLabel('VIP gift cards, Slack and address changes (SPEC §7.3, partly unsupported)')).toBe(
      'VIP gift cards, Slack and address changes (partly unsupported)',
    );
    expect(presetLabel('Stock trading (nothing supported)')).toBe('Stock trading (nothing supported)');
  });

  it('states the approval rule from the spec constraints and invents nothing when they are absent', () => {
    expect(approvalRule(spec({ approvalAbovePaise: 500000, maxAmountPaise: 1000000 }))).toBe(
      'Refunds above ₹5,000.00 wait for an approver; refunds above ₹10,000.00 are refused.',
    );
    expect(approvalRule(spec({}))).toBe('Not set in the spec.');
    expect(approvalRule(spec())).toBe('No refund tool, so nothing needs approval.');
  });
});
