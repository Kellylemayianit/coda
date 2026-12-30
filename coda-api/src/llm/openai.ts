import { LlmError, type ChatRequest, type ChatResult, type LlmPort, type ToolCall } from './types';

export interface Fetcher { fetch(input: string, init?: RequestInit): Promise<Response> }

/** Any OpenAI-compatible chat completions endpoint (OpenRouter, NVIDIA, Google's compat layer, Workers AI REST, a local server...). */
export class OpenAIAdapter implements LlmPort {
  constructor(private fetcher: Fetcher, private key: string, private baseUrl = 'https://api.openai.com/v1', private label = 'openai') {}

  async chat(req: ChatRequest): Promise<ChatResult> {
    const model = req.model ?? req.route;
    const body: Record<string, unknown> = { model, messages: req.messages, stream: !!req.stream };
    if (req.tools?.length) body.tools = req.tools;
    if (req.toolChoice) body.tool_choice = req.toolChoice;
    if (req.responseFormat) body.response_format = req.responseFormat;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.stream) body.stream_options = { include_usage: true };

    let res: Response;
    try {
      res = await this.fetcher.fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST', headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
    } catch (e) { throw new LlmError(0, `network error: ${e instanceof Error ? e.message : 'unknown'}`); }
    const callId = res.headers.get('x-request-id') ?? undefined;
    const provider = `${this.label}:${model}`;
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      const ra = Number(res.headers.get('retry-after'));
      throw new LlmError(res.status, `${this.label} ${res.status}: ${detail}`, Number.isFinite(ra) && ra > 0 ? ra : undefined);
    }
    if (!req.stream) {
      const j = (await res.json()) as any;
      const m = j?.choices?.[0]?.message ?? {};
      return { text: typeof m.content === 'string' ? m.content : '', toolCalls: normalizeCalls(m.tool_calls), usage: j?.usage, callId, provider };
    }
    return { ...(await readOpenAIStream(res, req.onText)), callId, provider };
  }
}

export function normalizeCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((c: any, i: number) => ({
    id: String(c?.id ?? `call_${i}`), type: 'function' as const,
    function: { name: String(c?.function?.name ?? c?.name ?? ''), arguments: argString(c?.function?.arguments ?? c?.arguments) },
  }));
}
export function argString(a: unknown): string { return typeof a === 'string' ? a : JSON.stringify(a ?? {}); }

/** Merge streamed OpenAI-style tool call delta chunks into an index-keyed map. */
export function accumulateToolCallDeltas(calls: Map<number, ToolCall>, deltas: unknown): void {
  if (!Array.isArray(deltas)) return;
  for (const t of deltas as any[]) {
    const i = typeof t?.index === 'number' ? t.index : 0;
    const cur = calls.get(i) ?? { id: t?.id ?? `call_${i}`, type: 'function' as const, function: { name: '', arguments: '' } };
    if (t?.id) cur.id = t.id;
    if (t?.function?.name) cur.function.name += t.function.name;
    if (t?.function?.arguments !== undefined) {
      cur.function.arguments += argString(t.function.arguments);
    }
    calls.set(i, cur);
  }
}

/** Parse an SSE body line by line. Calls `onData` with each JSON payload. */
export async function readSse(res: Response, onData: (j: any) => void): Promise<void> {
  if (!res.body) throw new LlmError(502, 'empty stream');
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  const handle = (line: string) => {
    if (!line.startsWith('data:')) return;
    const d = line.slice(5).trim();
    if (!d || d === '[DONE]') return;
    try { onData(JSON.parse(d)); } catch { /* ignore keep-alives and partial junk */ }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, nl).replace(/\r$/, '')); buf = buf.slice(nl + 1); }
  }
  if (buf) handle(buf);
}

async function readOpenAIStream(res: Response, onText?: (d: string) => void): Promise<Pick<ChatResult, 'text' | 'toolCalls' | 'usage'>> {
  let text = ''; let usage: ChatResult['usage'];
  const calls = new Map<number, ToolCall>();
  await readSse(res, (j) => {
    if (j.usage) usage = j.usage;
    const d = j.choices?.[0]?.delta; if (!d) return;
    if (typeof d.content === 'string' && d.content) { text += d.content; onText?.(d.content); }
    accumulateToolCallDeltas(calls, d.tool_calls);
  });
  return { text, toolCalls: [...calls.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]), usage };
}
