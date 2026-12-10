import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Db } from '../../db/client.js';
import { agents, compileSessions } from '../../db/schema/index.js';
import { AppError } from '../errors.js';
import { uuidv7 } from '../ids.js';
import type { LlmMode } from '../llm/types.js';
import { needsDraft, resultOf, stateOf, supportedTools, type Exchange } from './result.js';
import { buildCatalog, checkAnswer } from './stages.js';
import {
  draftOutputSchema,
  extractOutputSchema,
  type Answer,
  type CompileDomain,
  type CompileResult,
  type CompilerModel,
} from './types.js';

/** At most 3 rounds of answers per compile session (SPEC §4.1). */
export const MAX_ANSWER_ROUNDS = 3;

/** Zod at the model boundary: an output that doesn't fit the stage's schema is an error, never repaired. */
function parseModel<T>(schema: z.ZodType<T>, output: unknown, stage: string): T {
  const r = schema.safeParse(output);
  if (!r.success) {
    throw new AppError(
      'COMPILER_OUTPUT_INVALID',
      `The model's ${stage} output did not match the schema.`,
      502,
    );
  }
  return r.data;
}

/** Runs stage 3 (the model's draft) once, when the last question has been answered. */
async function withDraftIfDue(
  model: CompilerModel,
  domain: CompileDomain,
  exchanges: Exchange[],
): Promise<Exchange[]> {
  const state = stateOf(exchanges);
  if (!needsDraft(state)) return exchanges;
  const d = await model.draft({
    domain,
    description: state.description,
    catalog: buildCatalog(domain),
    supported: state.extract.supported,
  });
  return [
    ...exchanges,
    { stage: 'draft', raw: d.raw, output: parseModel(draftOutputSchema, d.output, 'draft') },
  ];
}

export type StartInput = {
  workspaceId: string;
  userId: string;
  domain: CompileDomain;
  description: string;
  agentId?: string;
};

/** POST compile-sessions: extract (stage 1), gap check (2), and the draft (3) if nothing is missing. */
export async function startCompile(db: Db, model: CompilerModel, input: StartInput): Promise<CompileResult> {
  if (input.agentId) {
    const [agent] = await db
      .select({ domain: agents.domain })
      .from(agents)
      .where(and(eq(agents.workspaceId, input.workspaceId), eq(agents.id, input.agentId)));
    if (!agent) throw new AppError('NOT_FOUND', 'Not found.', 404);
    if (agent.domain !== input.domain) {
      throw new AppError('DOMAIN_MISMATCH', `This agent is a ${agent.domain} agent.`, 400);
    }
  }
  const description = input.description.trim();
  const ex = await model.extract({ domain: input.domain, description, catalog: buildCatalog(input.domain) });
  const first: Exchange[] = [
    { stage: 'describe', description },
    { stage: 'extract', raw: ex.raw, output: parseModel(extractOutputSchema, ex.output, 'extract') },
  ];
  const exchanges = await withDraftIfDue(model, input.domain, first);
  const id = uuidv7();
  const result = resultOf(id, input.domain, model.mode, stateOf(exchanges));
  await db.insert(compileSessions).values({
    id,
    workspaceId: input.workspaceId,
    agentId: input.agentId ?? null,
    domain: input.domain,
    llmMode: model.mode,
    exchanges,
    draftSpec: result.draftSpec,
    createdBy: input.userId,
  });
  return result;
}

export type AnswerInput = { workspaceId: string; sessionId: string; answers: Answer[] };

/**
 * POST …/answers: stores one round of answers, runs the draft if it is now due, and returns the new
 * result. The model call happens outside any transaction; the write then only succeeds if nobody
 * changed the session meanwhile (same exchange count), so two concurrent rounds can't both land.
 */
export async function answerCompile(
  db: Db,
  modelFor: (mode: LlmMode) => CompilerModel,
  input: AnswerInput,
): Promise<CompileResult> {
  const [row] = await db
    .select()
    .from(compileSessions)
    .where(and(eq(compileSessions.workspaceId, input.workspaceId), eq(compileSessions.id, input.sessionId)));
  if (!row) throw new AppError('NOT_FOUND', 'Not found.', 404);
  if (row.status !== 'open')
    throw new AppError('COMPILE_SESSION_CLOSED', 'This compile session is closed.', 409);
  // The mode was fixed when the session started (SPEC §12.5); answers never switch it.
  const model = modelFor(row.llmMode as LlmMode);
  const before = stateOf(row.exchanges);
  if (before.extract.supported.length === 0) {
    throw new AppError(
      'NOTHING_SUPPORTED',
      'Nothing in this description is supported, so there is nothing to answer.',
      409,
    );
  }
  if (before.answerRounds >= MAX_ANSWER_ROUNDS) {
    throw new AppError(
      'TOO_MANY_ROUNDS',
      `At most ${MAX_ANSWER_ROUNDS} rounds of answers. Start a new compile.`,
      409,
    );
  }
  for (const a of input.answers) checkAnswer(supportedTools(before), a);

  const domain = row.domain as CompileDomain;
  const prior = row.exchanges as Exchange[];
  const exchanges = await withDraftIfDue(model, domain, [
    ...prior,
    { stage: 'answers', answers: input.answers },
  ]);
  const result = resultOf(row.id, domain, model.mode, stateOf(exchanges));
  const updated = await db
    .update(compileSessions)
    .set({ exchanges, draftSpec: result.draftSpec, updatedAt: sql`now()` })
    .where(
      and(
        eq(compileSessions.id, row.id),
        eq(compileSessions.workspaceId, input.workspaceId),
        eq(compileSessions.status, 'open'),
        // Prevents: two concurrent answer rounds both landing, the second overwriting the first.
        sql`jsonb_array_length(${compileSessions.exchanges}) = ${prior.length}`,
      ),
    )
    .returning({ id: compileSessions.id });
  if (updated.length === 0) {
    throw new AppError(
      'COMPILE_SESSION_CHANGED',
      'This compile session changed meanwhile. Reload it and try again.',
      409,
    );
  }
  return result;
}

/** Reads a session's current result (for reloads of the review screen). */
export async function getCompile(db: Db, workspaceId: string, sessionId: string): Promise<CompileResult> {
  const [row] = await db
    .select()
    .from(compileSessions)
    .where(and(eq(compileSessions.workspaceId, workspaceId), eq(compileSessions.id, sessionId)));
  if (!row) throw new AppError('NOT_FOUND', 'Not found.', 404);
  return resultOf(row.id, row.domain as CompileDomain, row.llmMode as LlmMode, stateOf(row.exchanges));
}
