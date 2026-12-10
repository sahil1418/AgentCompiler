import { describe, expect, it } from 'vitest';
import { resultOf, stateOf, type Exchange } from '../../src/core/compiler/result.js';
import { assembleSpec, checkAnswer, gapCheck } from '../../src/core/compiler/stages.js';
import type { ExtractOutput } from '../../src/core/compiler/types.js';
import { AppError } from '../../src/core/errors.js';
import { COMPILE_PRESETS, fakeCompilerModel } from '../../src/core/llm/fake/compile-presets.js';
import { specHash } from '../../src/core/spec/canonical.js';
import { DEMO_SUPPORT_SPEC } from '../../src/seed/support-spec.js';

const MAX = 'tools.create_refund.constraints.maxAmountPaise';
const APPROVAL = 'tools.create_refund.constraints.approvalAbovePaise';
const preset = (key: string) => COMPILE_PRESETS.find((p) => p.key === key)!;

/** Builds a session's exchanges the way the service does, with the fake model. */
async function exchangesFor(
  key: string,
  answers: { field: string; value: number }[] = [],
): Promise<Exchange[]> {
  const p = preset(key);
  const ex: Exchange[] = [
    { stage: 'describe', description: p.text },
    { stage: 'extract', raw: {}, output: p.extract },
  ];
  if (answers.length) ex.push({ stage: 'answers', answers });
  if (p.draft && resultOf('s', 'customer_support', 'fake', stateOf(ex)).questions.length === 0) {
    const d = await fakeCompilerModel.draft({
      domain: 'customer_support',
      description: p.text,
      catalog: { domain: 'customer_support', tools: [] },
      supported: p.extract.supported,
    });
    ex.push({ stage: 'draft', raw: d.raw, output: d.output as { spec: Record<string, unknown> } });
  }
  return ex;
}
const resultFor = async (key: string, answers?: { field: string; value: number }[]) =>
  resultOf('s', 'customer_support', 'fake', stateOf(await exchangesFor(key, answers)));

describe('T-COMP-01 gap check: code decides the questions and the defaults', () => {
  it('asks exactly the missing `ask` fields and fills and lists every `default` field', () => {
    const { questions, defaulted } = gapCheck(['get_order', 'create_refund', 'handoff_to_human'], new Map());
    expect(questions.map((q) => [q.id, q.field])).toEqual([
      ['q1', MAX],
      ['q2', APPROVAL],
    ]);
    expect(questions[0]!.hint).toBe('The platform maximum is ₹20,000.00.');
    expect(defaulted).toEqual([
      {
        field: 'tools.create_refund.constraints.windowDays',
        value: 30,
        reason: 'Not specified; platform default.',
      },
      {
        field: 'tools.create_refund.constraints.allowedReasons',
        value: ['damaged', 'not_received', 'wrong_item'],
        reason: 'Not specified; platform default.',
      },
      {
        field: 'tools.create_refund.constraints.maxPerRun',
        value: 1,
        reason: 'Not specified; platform default.',
      },
    ]);
  });

  it('asks nothing for a given value, and nothing at all for tools without constraints', () => {
    expect(gapCheck(['create_refund'], new Map([[MAX, 100]])).questions.map((q) => q.field)).toEqual([
      APPROVAL,
    ]);
    expect(gapCheck(['get_order', 'handoff_to_human'], new Map())).toEqual({ questions: [], defaulted: [] });
  });

  it('refuses an answer looser than the platform instead of clamping it, and unknown fields', () => {
    const tools = ['create_refund'];
    const codeOf = (fn: () => void) => {
      try {
        fn();
      } catch (e) {
        return e instanceof AppError ? e.code : 'not an AppError';
      }
      return 'no error';
    };
    expect(codeOf(() => checkAnswer(tools, { field: MAX, value: 3_000_000 }))).toBe(
      'ANSWER_LOOSER_THAN_PLATFORM',
    );
    expect(codeOf(() => checkAnswer(tools, { field: APPROVAL, value: 600_000 }))).toBe(
      'ANSWER_LOOSER_THAN_PLATFORM',
    );
    expect(() => checkAnswer(tools, { field: 'tools.get_order.constraints.x', value: 1 })).toThrow(
      /not a setting/,
    );
    expect(() => checkAnswer(tools, { field: MAX, value: 1_000_000 })).not.toThrow();
  });
});

describe('T-COMP-04 builder-given values override the model', () => {
  it('replaces every constraint value the model wrote with the builder value or the platform default', () => {
    const modelSpec = {
      ...DEMO_SUPPORT_SPEC,
      model: { provider: 'other', id: 'invented' },
      tools: [
        { name: 'get_order' },
        { name: 'handoff_to_human' },
        {
          name: 'create_refund',
          constraints: { maxAmountPaise: 1_500_000, approvalAbovePaise: 100, windowDays: 7 },
        },
      ],
    };
    const given = new Map<string, number>([
      [MAX, 1_000_000],
      [APPROVAL, 500_000],
    ]);
    const spec = assembleSpec('customer_support', modelSpec, given) as typeof DEMO_SUPPORT_SPEC;
    expect(spec.tools[2]!.constraints).toEqual({
      maxAmountPaise: 1_000_000,
      approvalAbovePaise: 500_000,
      windowDays: 30, // the model's 7 is dropped: not builder-given, so the platform default applies
      allowedReasons: ['damaged', 'not_received', 'wrong_item'],
      maxPerRun: 1,
    });
    expect(spec.model).toEqual(DEMO_SUPPORT_SPEC.model); // the pinned model is code's choice
  });
});

describe('T-COMP-03 the model invents a tool → validation fails, so saving is blocked', () => {
  it('keeps the unknown tool in the draft and reports UNKNOWN_TOOL', () => {
    const extract: ExtractOutput = {
      supported: [{ request: 'Refunds', mappedTo: ['get_order', 'create_refund', 'handoff_to_human'] }],
      unsupported: [],
      providedValues: [
        { field: MAX, value: 1_000_000 },
        { field: APPROVAL, value: 500_000 },
      ],
    };
    const spec = { ...DEMO_SUPPORT_SPEC, tools: [...DEMO_SUPPORT_SPEC.tools, { name: 'send_email' }] };
    const r = resultOf(
      's',
      'customer_support',
      'fake',
      stateOf([
        { stage: 'describe', description: 'x' },
        { stage: 'extract', raw: {}, output: extract },
        { stage: 'draft', raw: {}, output: { spec } },
      ]),
    );
    expect(r.status).toBe('needs_review');
    expect(r.validation?.ok).toBe(false);
    expect(r.validation?.errors.map((e) => e.code)).toEqual(['UNKNOWN_TOOL']);
  });
});

describe('fake compile presets give the documented outcomes', () => {
  it('full detail: ready, and the draft is exactly the demo support spec', async () => {
    const r = await resultFor('full_detail');
    expect(r.status).toBe('ready');
    expect(r.questions).toEqual([]);
    expect(specHash(r.draftSpec)).toBe(specHash(DEMO_SUPPORT_SPEC));
  });

  it('missing details: asks q1 and q2; once answered, ready', async () => {
    expect((await resultFor('missing_details')).questions.map((q) => q.field)).toEqual([MAX, APPROVAL]);
    const answered = await resultFor('missing_details', [
      { field: MAX, value: 800_000 },
      { field: APPROVAL, value: 300_000 },
    ]);
    expect(answered.status).toBe('ready');
  });

  it('§7.3: five unsupported, two questions, then needs_review with a draft of only the supported tools', async () => {
    const first = await resultFor('beyond_support');
    expect(first.status).toBe('needs_answers');
    expect(first.unsupported).toHaveLength(5);
    expect(first.draftSpec).toBeNull();
    const answered = await resultFor('beyond_support', [
      { field: MAX, value: 1_000_000 },
      { field: APPROVAL, value: 500_000 },
    ]);
    expect(answered.status).toBe('needs_review');
    expect(answered.validation?.ok).toBe(true);
    expect((answered.draftSpec as typeof DEMO_SUPPORT_SPEC).tools.map((t) => t.name)).toEqual([
      'get_order',
      'check_refund_eligibility',
      'create_refund',
      'handoff_to_human',
    ]);
  });

  it('trading: nothing supported, no draft', async () => {
    const r = await resultFor('trading');
    expect(r).toMatchObject({
      status: 'nothing_supported',
      draftSpec: null,
      validation: null,
      questions: [],
    });
    expect(r.unsupported).toHaveLength(1);
  });
});
