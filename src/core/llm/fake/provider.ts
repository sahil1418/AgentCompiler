import { z } from 'zod';
import { AppError } from '../../errors.js';
import type { LlmProvider, NeutralTurn } from '../types.js';
import { respondToSupport } from './support-responder.js';

const fakeRaw = z.union([
  z.object({ fake: z.literal(true), text: z.string() }),
  z.object({
    fake: z.literal(true),
    toolCalls: z.array(z.object({ id: z.string(), name: z.string(), args: z.unknown() })),
  }),
]);

/** Fake AI (SPEC §12.5): replaces only the model response. Labelled 'fake' everywhere it is recorded. */
export const fakeProvider: LlmProvider = {
  provider: 'fake',
  model: 'fake',
  mode: 'fake',
  generate: async (req) => respondToSupport(req),
  replayTurn: (raw): NeutralTurn => {
    const r = fakeRaw.safeParse(raw);
    if (!r.success)
      throw new AppError('LLM_REPLAY_INVALID', 'A stored fake response could not be replayed.', 500);
    return 'text' in r.data
      ? { role: 'assistant', text: r.data.text, raw }
      : { role: 'assistant', toolCalls: r.data.toolCalls, raw };
  },
};
