import { z } from 'zod';
import type { LlmMode } from '../llm/types.js';
import { validateSpec } from '../spec/validate.js';
import type { ConstraintValue } from '../tools/types.js';
import { assembleSpec, gapCheck } from './stages.js';
import {
  answerSchema,
  draftOutputSchema,
  extractOutputSchema,
  type CompileDomain,
  type CompileResult,
  type DraftOutput,
  type ExtractOutput,
} from './types.js';

/**
 * A compile session's history, stored in compile_sessions.exchanges (SPEC §16.2): the description,
 * each model exchange (raw and parsed), the builder's answers and the save. The current result is
 * always recomputed from it, so there is one source of truth.
 */
export const exchangeSchema = z.discriminatedUnion('stage', [
  z.object({ stage: z.literal('describe'), description: z.string() }),
  z.object({ stage: z.literal('extract'), raw: z.unknown(), output: extractOutputSchema }),
  z.object({ stage: z.literal('answers'), answers: z.array(answerSchema) }),
  z.object({ stage: z.literal('draft'), raw: z.unknown(), output: draftOutputSchema }),
  z.object({ stage: z.literal('saved'), agentId: z.string().uuid(), versionId: z.string().uuid() }),
]);
export type Exchange = z.infer<typeof exchangeSchema>;

export type SessionState = {
  description: string;
  extract: ExtractOutput;
  answers: Map<string, ConstraintValue>;
  answerRounds: number;
  draft: DraftOutput | null;
  saved: { agentId: string; versionId: string } | null;
};

export function stateOf(exchanges: unknown): SessionState {
  const list = z.array(exchangeSchema).parse(exchanges);
  const describe = list.find((e) => e.stage === 'describe');
  const extract = list.find((e) => e.stage === 'extract');
  if (!describe || !extract) throw new Error('compile session has no description or extract stage');
  const answers = new Map<string, ConstraintValue>();
  let answerRounds = 0;
  let draft: DraftOutput | null = null;
  let saved: SessionState['saved'] = null;
  for (const e of list) {
    if (e.stage === 'answers') {
      answerRounds += 1;
      for (const a of e.answers) answers.set(a.field, a.value);
    } else if (e.stage === 'draft') draft = e.output;
    else if (e.stage === 'saved') saved = { agentId: e.agentId, versionId: e.versionId };
  }
  return { description: describe.description, extract: extract.output, answers, answerRounds, draft, saved };
}

export const supportedTools = (s: SessionState) => [
  ...new Set(s.extract.supported.flatMap((x) => x.mappedTo)),
];

/** Builder-given values: stated in the description, then answers (the latest answer wins). */
export function givenValues(s: SessionState): Map<string, ConstraintValue> {
  const given = new Map<string, ConstraintValue>();
  for (const v of s.extract.providedValues) given.set(v.field, v.value);
  for (const [k, v] of s.answers) given.set(k, v);
  return given;
}

/** True when stage 3 (the model's draft) is due: something is supported, no question is open, no draft yet. */
export function needsDraft(s: SessionState): boolean {
  if (s.draft || s.extract.supported.length === 0) return false;
  return gapCheck(supportedTools(s), givenValues(s)).questions.length === 0;
}

export function resultOf(
  sessionId: string,
  domain: CompileDomain,
  llmMode: LlmMode,
  s: SessionState,
): CompileResult {
  const base = {
    sessionId,
    llmMode,
    domain,
    supported: s.extract.supported,
    unsupported: s.extract.unsupported,
  };
  if (s.extract.supported.length === 0) {
    return {
      ...base,
      status: 'nothing_supported',
      questions: [],
      defaulted: [],
      draftSpec: null,
      validation: null,
    };
  }
  const given = givenValues(s);
  const { questions, defaulted } = gapCheck(supportedTools(s), given);
  if (questions.length > 0 || !s.draft) {
    return { ...base, status: 'needs_answers', questions, defaulted, draftSpec: null, validation: null };
  }
  const spec = assembleSpec(domain, s.draft.spec, given);
  const validation = validateSpec(spec);
  const clean = validation.ok && s.extract.unsupported.length === 0 && validation.warnings.length === 0;
  return {
    ...base,
    status: clean ? 'ready' : 'needs_review',
    questions: [],
    defaulted,
    draftSpec: validation.ok ? validation.spec : spec,
    validation,
  };
}
