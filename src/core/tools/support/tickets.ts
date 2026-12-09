import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { conversations, ticketNotes } from '../../../db/schema/index.js';
import { AppError } from '../../errors.js';
import { defineTool, type ToolContext } from '../types.js';

function requireConversation(ctx: ToolContext): string {
  if (!ctx.conversationId) throw new AppError('NO_CONVERSATION', 'This run has no conversation.', 400);
  return ctx.conversationId;
}

export const addTicketNote = defineTool({
  name: 'add_ticket_note',
  domain: 'customer_support',
  description:
    "Add an internal note to this conversation's ticket, for the support team. The customer does not see it.",
  effect: 'write',
  args: z.object({ note: z.string().trim().min(1).max(2000) }).strict(),
  result: z.object({ noteId: z.string() }),
  constraints: {},
  retry: { maxAttempts: 3 },
  handler: async (ctx, args) => {
    const [row] = await ctx.db
      .insert(ticketNotes)
      .values({
        workspaceId: ctx.workspaceId,
        conversationId: requireConversation(ctx),
        body: args.note,
        idempotencyKey: ctx.idempotencyKey,
        createdByRunId: ctx.runId,
      })
      .returning({ id: ticketNotes.id });
    return { noteId: row!.id };
  },
});

/** Marks the conversation as needing a person. The runtime then ends the run with outcome handed_off. */
export const handoffToHuman = defineTool({
  name: 'handoff_to_human',
  domain: 'customer_support',
  description:
    'Pass the conversation to a person on the support team. Use it when the customer asks for a person, or when a tool says a person must handle the request.',
  effect: 'write',
  args: z.object({ reason: z.string().trim().min(1).max(500) }).strict(),
  result: z.object({ handedOff: z.literal(true) }),
  constraints: {},
  retry: { maxAttempts: 3 },
  handler: async (ctx) => {
    await ctx.db
      .update(conversations)
      .set({ status: 'needs_human' })
      .where(
        and(eq(conversations.workspaceId, ctx.workspaceId), eq(conversations.id, requireConversation(ctx))),
      );
    return { handedOff: true as const };
  },
});
