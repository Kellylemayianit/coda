/** The only thing the agent knows about models: a chat completion with tools and optional streaming. */
export interface ToolDef { type: 'function'; function: { name: string; description: string; parameters: unknown } }
export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ChatRequest {
  /** Logical role: master, master_retry or shadow. The router maps it to concrete models. */
  route: string;
  /** Set by the router. Adapters used directly fall back to `route`. */
  model?: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  toolChoice?: 'auto' | 'none' | 'required';
  responseFormat?: unknown;
  stream?: boolean;
  temperature?: number;
  onText?: (delta: string) => void;
}
export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  callId?: string;
  /** e.g. "workers-ai:@cf/openai/gpt-oss-120b" */
  provider?: string;
}
export interface LlmPort { chat(req: ChatRequest): Promise<ChatResult> }

export class LlmError extends Error {
  constructor(public status: number, message: string, public retryAfterSec?: number) { super(message); }
  /** Worth trying the next model: rate limited, server trouble, unknown model or bad tool support. */
  get fallbackWorthy() { return this.status === 429 || this.status >= 500 || this.status === 404 || this.status === 400 || this.status === 0 || this.status === 408; }
}
