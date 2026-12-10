import { z } from 'zod';
import type { LlmMode } from '../llm/types.js';
import type { AgentSpec } from '../spec/schema.js';
import type { ValidationResult } from '../spec/validate.js';

/**
 * Compiler contract (SPEC §7.2) and the structured outputs the model must return (§7.1). Both model
 * outputs are Zod-validated at the boundary (CLAUDE.md): a fake script or a real provider that
 * returns something else is an error, never guessed at.
 */
export type CompileDomain = 'customer_support' | 'inventory';
export type CompileStatus = 'needs_answers' | 'needs_review' | 'ready' | 'nothing_supported';

const constraintValue = z.union([z.number().int().min(0), z.array(z.string().min(1)).max(20), z.boolean()]);

/** A constraint path in the compiler's own words, e.g. "tools.create_refund.constraints.maxAmountPaise". */
export const fieldPath = z.string().regex(/^tools\.[a-z][a-z0-9_]*\.constraints\.[A-Za-z]+$/);

export const unsupportedSchema = z
  .object({
    request: z.string().min(1).max(300),
    reason: z.string().min(1).max(500),
    nearestSupported: z.string().min(1).max(64).nullable(),
    suggestion: z.string().min(1).max(500),
  })
  .strict();

/** Stage 1 output: what was asked for, mapped to registry tools or marked unsupported. */
export const extractOutputSchema = z
  .object({
    supported: z
      .array(
        z
          .object({
            request: z.string().min(1).max(300),
            mappedTo: z.array(z.string().min(1).max(64)).min(1).max(20),
          })
          .strict(),
      )
      .max(20),
    unsupported: z.array(unsupportedSchema).max(20),
    providedValues: z.array(z.object({ field: fieldPath, value: constraintValue }).strict()).max(20),
  })
  .strict();

/** Stage 3 output: the model's full spec. Only its shape as an object is checked here; §6.4 does the rest. */
export const draftOutputSchema = z.object({ spec: z.record(z.string(), z.unknown()) }).strict();

export type ExtractOutput = z.infer<typeof extractOutputSchema>;
export type DraftOutput = z.infer<typeof draftOutputSchema>;
export type Unsupported = z.infer<typeof unsupportedSchema>;

export const answerSchema = z.object({ field: fieldPath, value: constraintValue }).strict();
export type Answer = z.infer<typeof answerSchema>;

export type Question = { id: string; field: string; question: string; hint?: string };
export type Defaulted = { field: string; value: unknown; reason: string };

export type CompileResult = {
  sessionId: string;
  status: CompileStatus;
  llmMode: LlmMode;
  domain: CompileDomain;
  supported: { request: string; mappedTo: string[] }[];
  unsupported: Unsupported[];
  questions: Question[];
  defaulted: Defaulted[];
  draftSpec: AgentSpec | Record<string, unknown> | null;
  validation: ValidationResult | null;
};

/** What the compiler sends the model about the platform: generated from the registry (§7.1 stage 1). */
export type CompilerCatalog = {
  domain: CompileDomain;
  tools: {
    name: string;
    description: string;
    effect: 'read' | 'write';
    constraints: { key: string; label: string; kind: string; platform: unknown }[];
  }[];
};

/**
 * The model side of the compiler. Real providers (phase 3) and the fake presets implement it.
 * `output` is the structured JSON the stage asked for; `raw` is stored verbatim in the session.
 */
export interface CompilerModel {
  readonly mode: LlmMode;
  extract(input: { domain: CompileDomain; description: string; catalog: CompilerCatalog }): Promise<{
    raw: unknown;
    output: unknown;
  }>;
  draft(input: {
    domain: CompileDomain;
    description: string;
    catalog: CompilerCatalog;
    supported: ExtractOutput['supported'];
  }): Promise<{ raw: unknown; output: unknown }>;
}
