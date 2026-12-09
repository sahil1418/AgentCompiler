/**
 * How tool results are written into tool turns, for every provider. Errors carry a stable code, so the
 * model (and the fake responder) can react to ALREADY_REFUNDED, APPROVAL_REJECTED and so on.
 */
export type ToolErrorPayload = { error: { code: string; message: string } };

export function encodeToolResult(result: unknown): string {
  return JSON.stringify(result);
}

export function encodeToolError(code: string, message: string): string {
  const payload: ToolErrorPayload = { error: { code, message } };
  return JSON.stringify(payload);
}

/** The extra calls in one response are never executed (D3); each still gets an explicit result. */
export const SKIPPED_RESULT = encodeToolError('SKIPPED', 'skipped: only one tool call per step');
