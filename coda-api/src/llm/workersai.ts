import { LlmError, type ChatRequest, type ChatResult, type LlmPort, type ToolCall } from './types';
import { argString, normalizeCalls, readSse } from './openai';

/** Cloudflare Workers AI through the AI binding: no API key, models hosted by Cloudflare. */
export interface AiBinding { run(model: string, input: Record<string, unknown>): Promise<unknown> }
export interface WorkersAiOptions {
  /** 'openai' sends tools as {type:'function',function:{...}} (newer models). 'flat' sends {name,description,parameters} (older models). */
  toolFormat?: 'openai' | 'flat';
  /** Disable streaming for models whose stream format is unreliable. Text still arrives, in one piece. */
  stream?: boolean;
}

export class WorkersAiAdapter implements LlmPort {
  constructor(private ai: AiBinding, private opts: WorkersAiOptions = {}) {}

  async chat(req: ChatRequest): Promise<ChatResult> {
    const model = req.model ?? req.route;
    const input: Record<string, unknown> = { messages: req.messages };
    if (req.tools?.length) input.tools = this.opts.toolFormat === 'flat' ? req.tools.map((t) => t.function) : req.tools;
    if (req.toolChoice && this.opts.toolFormat !== 'flat') input.tool_choice = req.toolChoice;
    if (req.responseFormat) input.response_format = req.responseFormat;
    if (req.temperature !== undefined) input.temperature = req.temperature;
    const stream = !!req.stream && this.opts.stream !== false;
    if (stream) input.stream = true;
    const provider = `workers-ai:${model}`;

    let out: unknown;
    try { out = await this.ai.run(model, input); }
    catch (e) { throw toLlmError(e); }

    if (stream && out instanceof ReadableStream) {
      return { ...(await readWorkersStream(out, req.onText)), provider };
    }
    const r = parseWorkersResult(out);
    if (req.stream && r.text) req.onText?.(r.text);
    return { ...r, provider };
  }
}

function toLlmError(e: unknown): LlmError {
  const msg = e instanceof Error ? e.message : String(e);
  const code = /\b(\d{3})\b/.exec(msg)?.[1];
  const status = /rate limit|too many/i.test(msg) ? 429 : /not found|no such model|unknown model/i.test(msg) ? 404 : code && Number(code) >= 400 ? Number(code) : 500;
  return new LlmError(status, `workers-ai: ${msg.slice(0, 300)}`);
}

/** Handles both shapes Workers AI models return: OpenAI-style `choices`, and the older `{response, tool_calls}`. */
export function parseWorkersResult(out: unknown): Omit<ChatResult, 'provider'> {
  const o = out as any;
  if (o?.choices?.[0]?.message) {
    const m = o.choices[0].message;
    return { text: typeof m.content === 'string' ? m.content : '', toolCalls: normalizeCalls(m.tool_calls), usage: o.usage };
  }
  const r = o?.result ?? o;
  const text = typeof r?.response === 'string' ? r.response : typeof r?.response === 'object' && r?.response !== null ? JSON.stringify(r.response) : '';
  return { text, toolCalls: normalizeCalls(r?.tool_calls), usage: r?.usage };
}

async function readWorkersStream(body: ReadableStream, onText?: (d: string) => void): Promise<Pick<ChatResult, 'text' | 'toolCalls' | 'usage'>> {
  let text = ''; let usage: ChatResult['usage'];
  const byIndex = new Map<number, ToolCall>(); const whole: ToolCall[] = [];
  await readSse(new Response(body), (j) => {
    if (j.usage) usage = j.usage;
    const d = j.choices?.[0]?.delta;
    const piece = typeof d?.content === 'string' ? d.content : typeof j.response === 'string' ? j.response : '';
    if (piece) { text += piece; onText?.(piece); }
    for (const t of d?.tool_calls ?? []) {
      const i = typeof t.index === 'number' ? t.index : 0;
      const cur = byIndex.get(i) ?? { id: t.id ?? `call_${i}`, type: 'function' as const, function: { name: '', arguments: '' } };
      if (t.id) cur.id = t.id;
      if (t.function?.name) cur.function.name += t.function.name;
      if (t.function?.arguments !== undefined) cur.function.arguments += argString(t.function.arguments);
      byIndex.set(i, cur);
    }
    if (Array.isArray(j.tool_calls)) whole.push(...normalizeCalls(j.tool_calls));
  });
  const toolCalls = byIndex.size ? [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]) : whole;
  return { text, toolCalls, usage };
}
