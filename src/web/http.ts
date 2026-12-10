/**
 * Thin JSON client for the API (SPEC §17). Errors keep the server's stable `code` so screens can react
 * to specific cases (FAKE_INPUT_NOT_PRESET, SELF_APPROVAL, …) without matching message text.
 */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data: unknown = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(
      err?.code ?? 'HTTP_ERROR',
      err?.message ?? `Request failed (${res.status}).`,
      res.status,
    );
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
};

export type LlmMode = 'real' | 'fake';
export type Me = {
  user: { id: string; email: string; name: string };
  isDemo: boolean;
  workspaces: { id: string; name: string; kind: string; roles: string[] }[];
};

export type Issue = { code: string; path: string; message: string };
export type Validation = { ok: boolean; errors: Issue[]; warnings: Issue[] };
export type SpecTool = { name: string; constraints?: Record<string, number | string[] | boolean> };
export type Spec = {
  name: string;
  purpose: string;
  instructions: string[];
  tools: SpecTool[];
  limits: Record<string, number>;
  escalation: { onUnsure: string; handoffMessage?: string };
};
export type CompileResult = {
  sessionId: string;
  status: 'needs_answers' | 'needs_review' | 'ready' | 'nothing_supported';
  llmMode: LlmMode;
  domain: string;
  supported: { request: string; mappedTo: string[] }[];
  unsupported: { request: string; reason: string; nearestSupported: string | null; suggestion: string }[];
  questions: { id: string; field: string; question: string; hint?: string }[];
  defaulted: { field: string; value: unknown; reason: string }[];
  draftSpec: Spec | null;
  validation: Validation | null;
};
export type Preset = { key: string; label: string; text: string; expect: string };
export type Presets = { agentDescriptions: Preset[]; customerMessages: Preset[] };

export type AgentRow = {
  id: string;
  name: string;
  domain: string;
  activeVersionId: string | null;
  activeVersionNumber: number | null;
};
export type VersionRow = {
  id: string;
  versionNumber: number;
  source: string;
  llmMode: LlmMode | null;
  specHash: string;
  createdAt: string;
};

export type Run = {
  id: string;
  status: string;
  outcome: string | null;
  failureReason: string | null;
  llmMode: LlmMode;
  provider: string;
  model: string;
  stepCount: number;
  toolCallCount: number;
  inputTokens: number;
  outputTokens: number;
  reclaimCount: number;
  conversationId: string | null;
  createdAt: string;
  finishedAt: string | null;
};
export type Step = {
  id: string;
  stepIndex: number;
  kind: string;
  status: string;
  llmRawResponse: unknown;
  llmNormalized: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
  error: unknown;
  /** Recorded by the worker (database time). */
  startedAt: string;
  finishedAt: string | null;
};
export type ToolCall = {
  id: string;
  stepIndex: number;
  callIndex: number;
  toolName: string;
  args: unknown;
  status: string;
  policyDecision: unknown;
  attempts: number;
  result: unknown;
  error: unknown;
};
export type Approval = {
  id: string;
  runId: string;
  toolCallId: string;
  status: string;
  summary: string;
  amountPaise: number | null;
  requestedArgs: unknown;
  expiresAt: string;
  decidedAt: string | null;
  note: string | null;
  createdAt: string;
};
export type Trace = { run: Run; steps: Step[]; toolCalls: ToolCall[]; approvals: Approval[] };
export type Message = { id: string; role: string; content: string; runId: string | null; createdAt: string };

/** Run states a run can still leave (SPEC §10.3). Everything else is final. */
export const UNFINISHED = ['queued', 'running', 'waiting_approval'];

/** ₹ from integer paise, Indian grouping. Display only: money stays integer paise everywhere else. */
export function inr(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
