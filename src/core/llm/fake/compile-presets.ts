import type { CompilerModel, ExtractOutput } from '../../compiler/types.js';
import { AppError } from '../../errors.js';
import { DEMO_SUPPORT_SPEC } from '../../../seed/support-spec.js';

/**
 * Fake-AI agent descriptions (SPEC §12.5, PLAN P4): full detail, missing details, the §7.3 example,
 * and "trading". In fake mode the API accepts ONLY these texts, so no compile can reach a missing
 * script. Each has a fixed extract output and draft; code does the rest exactly as in real mode.
 */
export type CompilePreset = {
  key: string;
  label: string;
  domain: 'customer_support';
  text: string;
  expect: string;
  extract: ExtractOutput;
  /** The model's draft: name and tool list. Behaviour text comes from the demo spec. */
  draft: { name: string; tools: string[] } | null;
};

const ALL_SUPPORT_TOOLS = DEMO_SUPPORT_SPEC.tools.map((t) => t.name);
const REFUND_TOOLS = ['get_order', 'check_refund_eligibility', 'create_refund', 'handoff_to_human'];

export const COMPILE_PRESETS: readonly CompilePreset[] = [
  {
    key: 'full_detail',
    label: 'Refund assistant, all details given',
    domain: 'customer_support',
    text: 'Answer order questions and refund damaged, missing or wrong items. Refunds can be up to ₹10,000, and anything above ₹5,000 needs a person to approve it first. Hand the customer to a person when they ask for one.',
    expect: 'Ready to save: no questions, nothing unsupported.',
    extract: {
      supported: [
        { request: 'Answer order questions', mappedTo: ['get_order', 'list_customer_orders'] },
        {
          request: 'Refund damaged, missing or wrong items',
          mappedTo: ['check_refund_eligibility', 'create_refund', 'add_ticket_note'],
        },
        { request: 'Hand the customer to a person', mappedTo: ['handoff_to_human'] },
      ],
      unsupported: [],
      providedValues: [
        { field: 'tools.create_refund.constraints.maxAmountPaise', value: 1_000_000 },
        { field: 'tools.create_refund.constraints.approvalAbovePaise', value: 500_000 },
      ],
    },
    draft: { name: 'Refund assistant', tools: ALL_SUPPORT_TOOLS },
  },
  {
    key: 'missing_details',
    label: 'Refund helper, amounts not given (asks questions)',
    domain: 'customer_support',
    text: 'Help customers with refunds for damaged items and with questions about their orders.',
    expect: 'Asks for the largest refund and the approval threshold, then is ready to save.',
    extract: {
      supported: [
        { request: 'Questions about their orders', mappedTo: ['get_order', 'list_customer_orders'] },
        {
          request: 'Refunds for damaged items',
          mappedTo: ['check_refund_eligibility', 'create_refund', 'add_ticket_note', 'handoff_to_human'],
        },
      ],
      unsupported: [],
      providedValues: [],
    },
    draft: { name: 'Refund helper', tools: ALL_SUPPORT_TOOLS },
  },
  {
    key: 'beyond_support',
    label: 'VIP gift cards, Slack and address changes (SPEC §7.3, partly unsupported)',
    domain: 'customer_support',
    text: 'Handle refund requests. If the customer is a VIP, also send them a ₹500 gift card by email and post a note in our Slack #vip channel. It should also be able to change the shipping address on open orders.',
    expect: 'Lists five unsupported requests, asks two questions, then needs you to acknowledge them.',
    extract: {
      supported: [{ request: 'Handle refund requests', mappedTo: REFUND_TOOLS }],
      unsupported: [
        {
          request: 'Detect whether a customer is a VIP',
          reason: 'Customer records have no VIP or tier field, so the agent cannot know this.',
          nearestSupported: null,
          suggestion: 'Remove the VIP condition, or ask the platform team to add a customer tier field.',
        },
        {
          request: 'Send a ₹500 gift card',
          reason:
            'There is no gift card or store-credit tool, and refunds are only for whole units of items bought.',
          nearestSupported: 'handoff_to_human',
          suggestion: 'Goodwill amounts go to a person.',
        },
        {
          request: 'Email the customer',
          reason: 'There is no email tool. The agent can only reply inside the conversation.',
          nearestSupported: null,
          suggestion: "The agent's reply in the conversation is the customer-facing message.",
        },
        {
          request: 'Post a note in Slack #vip',
          reason: 'There is no Slack or messaging integration.',
          nearestSupported: 'add_ticket_note',
          suggestion: 'The agent can add an internal note to the support ticket instead.',
        },
        {
          request: 'Change the shipping address on open orders',
          reason: 'No tool can modify orders.',
          nearestSupported: 'handoff_to_human',
          suggestion: 'The agent can hand these requests to a person.',
        },
      ],
      providedValues: [],
    },
    draft: { name: 'Refund handler', tools: REFUND_TOOLS },
  },
  {
    key: 'trading',
    label: 'Stock trading (nothing supported)',
    domain: 'customer_support',
    text: 'An agent that trades stocks when the price drops.',
    expect: 'Nothing supported: no draft, with an explanation.',
    extract: {
      supported: [],
      unsupported: [
        {
          request: 'Trade stocks when the price drops',
          reason:
            'There are no trading or market-data tools. This platform runs support and inventory agents.',
          nearestSupported: null,
          suggestion: 'Describe a customer support agent (orders and refunds) instead.',
        },
      ],
      providedValues: [],
    },
    draft: null,
  },
];

export function findCompilePreset(text: string, domain: string): CompilePreset | undefined {
  const t = text.trim();
  return COMPILE_PRESETS.find((p) => p.text === t && p.domain === domain);
}

function presetFor(description: string, domain: string): CompilePreset {
  const p = findCompilePreset(description, domain);
  // The route only lets presets through, so reaching this is a bug: a hard error, never a default.
  if (!p) throw new AppError('FAKE_SCRIPT_MISSING', 'No fake compile script for this description.', 500);
  return p;
}

/** The fake compiler model: replays the preset's outputs. `raw` is the same object, labelled fake. */
export const fakeCompilerModel: CompilerModel = {
  mode: 'fake',
  async extract({ description, domain }) {
    const output = presetFor(description, domain).extract;
    return { raw: { fake: true, stage: 'extract', output }, output };
  },
  async draft({ description, domain }) {
    const d = presetFor(description, domain).draft;
    if (!d) throw new AppError('FAKE_SCRIPT_MISSING', 'This fake compile script has no draft.', 500);
    // Tool entries carry no constraints: the compiler's code fills them from answers and defaults.
    const output = { spec: { ...DEMO_SUPPORT_SPEC, name: d.name, tools: d.tools.map((name) => ({ name })) } };
    return { raw: { fake: true, stage: 'draft', output }, output };
  },
};
