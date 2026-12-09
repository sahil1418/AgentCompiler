/**
 * Provider-neutral LLM types (SPEC §10.2, §12.1). Nothing outside src/core/llm knows which provider
 * is in use. Responses are stored twice: `raw` verbatim (for replay) and the normalized outcome.
 */
export type NeutralToolCall = { id: string; name: string; args: unknown };

export type NeutralTurn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text?: string; toolCalls?: NeutralToolCall[]; raw?: unknown }
  | { role: 'tool'; callId: string; name: string; content: string; isError: boolean };

export type NeutralTool = { name: string; description: string; parameters: Record<string, unknown> };

export type NeutralRequest = { system: string; turns: NeutralTurn[]; tools: NeutralTool[] };

export type LlmOutcome = {
  outcome: 'final_text' | 'tool_calls' | 'refused' | 'truncated';
  text?: string;
  toolCalls?: NeutralToolCall[];
  usage: { inputTokens: number; outputTokens: number };
  raw: unknown;
};

export type LlmMode = 'real' | 'fake';

export interface LlmProvider {
  readonly provider: string;
  readonly model: string;
  readonly mode: LlmMode;
  generate(
    req: NeutralRequest,
    opts: { purpose: 'agent_step'; maxOutputTokens: number },
  ): Promise<LlmOutcome>;
  /** Rebuilds a model turn from its stored raw response, in the exact form this provider needs (§10.2). */
  replayTurn(raw: unknown): NeutralTurn;
}
