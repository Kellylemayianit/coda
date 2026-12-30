import { describe, it, expect } from 'vitest';
import { WorkersAiAdapter, parseWorkersResult, type AiBinding } from '../src/llm/workersai';
import { buildRouter, getRouter, loadRoutes, DEFAULT_ROUTES } from '../src/llm/config';

const args = { summary: 'x', ops: [{ op: 'set_volume', clipId: 'a', volume: 0.5 }] };
const sse = (chunks: unknown[]) => new ReadableStream({ start(c) { const e = new TextEncoder(); for (const j of chunks) c.enqueue(e.encode(`data: ${JSON.stringify(j)}\n\n`)); c.enqueue(e.encode('data: [DONE]\n\n')); c.close(); } });
const ai = (fn: (model: string, input: Record<string, unknown>) => unknown): AiBinding & { calls: { model: string; input: Record<string, unknown> }[] } => {
  const calls: { model: string; input: Record<string, unknown> }[] = [];
  return { calls, async run(model, input) { calls.push({ model, input }); return fn(model, input); } };
};

describe('Workers AI result parsing', () => {
  it('reads the OpenAI-style shape', () => {
    const r = parseWorkersResult({ choices: [{ message: { content: 'hi', tool_calls: [{ id: 't1', type: 'function', function: { name: 'propose_edit', arguments: JSON.stringify(args) } }] } }], usage: { prompt_tokens: 3 } });
    expect(r.text).toBe('hi'); expect(JSON.parse(r.toolCalls[0]!.function.arguments)).toEqual(args);
  });
  it('reads the older {response, tool_calls} shape, including object arguments', () => {
    const r = parseWorkersResult({ response: null, tool_calls: [{ name: 'propose_edit', arguments: args }] });
    expect(r.toolCalls[0]!.function.name).toBe('propose_edit'); expect(JSON.parse(r.toolCalls[0]!.function.arguments)).toEqual(args);
    expect(parseWorkersResult({ result: { response: 'plain' } }).text).toBe('plain');
  });
});

describe('WorkersAiAdapter', () => {
  it('sends OpenAI-style tools by default and flat tools for older models', async () => {
    const tool = { type: 'function' as const, function: { name: 'propose_edit', description: 'd', parameters: { type: 'object' } } };
    const a = ai(() => ({ response: 'ok' }));
    await new WorkersAiAdapter(a).chat({ route: 'master', model: '@cf/x/y', messages: [], tools: [tool], toolChoice: 'auto' });
    expect((a.calls[0]!.input.tools as unknown[])[0]).toEqual(tool); expect(a.calls[0]!.input.tool_choice).toBe('auto');
    const b = ai(() => ({ response: 'ok' }));
    await new WorkersAiAdapter(b, { toolFormat: 'flat' }).chat({ route: 'master', model: '@cf/x/y', messages: [], tools: [tool] });
    expect((b.calls[0]!.input.tools as unknown[])[0]).toEqual(tool.function); expect(b.calls[0]!.input.tool_choice).toBeUndefined();
  });
  it('streams text and assembles tool-call deltas from an OpenAI-style stream', async () => {
    const a = ai(() => sse([
      { choices: [{ delta: { content: 'Plan' } }] }, { choices: [{ delta: { content: 'ning' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'propose_edit', arguments: JSON.stringify(args).slice(0, 20) } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args).slice(20) } }] } }] },
    ]));
    const seen: string[] = [];
    const r = await new WorkersAiAdapter(a).chat({ route: 'master', model: 'm', messages: [], stream: true, onText: (d) => seen.push(d) });
    expect(seen.join('')).toBe('Planning'); expect(JSON.parse(r.toolCalls[0]!.function.arguments)).toEqual(args); expect(r.provider).toBe('workers-ai:m');
  });
  it('streams the older {response} chunk format too', async () => {
    const a = ai(() => sse([{ response: 'Hel' }, { response: 'lo' }]));
    const r = await new WorkersAiAdapter(a).chat({ route: 'shadow', model: 'm', messages: [], stream: true });
    expect(r.text).toBe('Hello');
  });
  it('can disable streaming per model and still deliver the text', async () => {
    const a = ai(() => ({ response: 'whole answer' }));
    const seen: string[] = [];
    await new WorkersAiAdapter(a, { stream: false }).chat({ route: 'master', model: 'm', messages: [], stream: true, onText: (d) => seen.push(d) });
    expect(a.calls[0]!.input.stream).toBeUndefined(); expect(seen).toEqual(['whole answer']);
  });
  it('maps binding errors to fallback-worthy statuses', async () => {
    const a = ai(() => { throw new Error('3040: no such model'); });
    await expect(new WorkersAiAdapter(a).chat({ route: 'master', model: 'm', messages: [] })).rejects.toMatchObject({ status: 404 });
  });
});

describe('route configuration', () => {
  it('ships three different model families as defaults', () => {
    const fam = (r: string) => DEFAULT_ROUTES[r]![0]!.model.split('/')[1];
    expect(new Set([fam('master'), fam('master_retry'), fam('shadow')]).size).toBe(3);
  });
  it('builds only targets that are usable and returns null with none', () => {
    expect(buildRouter({})).toBeNull();
    expect(buildRouter({ AI: ai(() => ({})) })).not.toBeNull();
    const custom = JSON.stringify({ master: [{ type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_KEY', model: 'm' }] });
    expect(buildRouter({ LLM_ROUTES: custom })).toBeNull();                                  // key missing, no AI binding
    expect(buildRouter({ LLM_ROUTES: custom, OPENROUTER_KEY: 'k' })).not.toBeNull();
  });
  it('rejects malformed overrides loudly', () => {
    expect(() => loadRoutes('{"master": []}')).toThrow();
    expect(() => loadRoutes('{"master":[{"type":"openai","model":"m","baseUrl":"http://x","keyEnv":"lower"}]}')).toThrow();
  });
  it('caches the router per isolate config and rebuilds when config changes', () => {
    const envAi = { AI: ai(() => ({})) };
    const r1 = getRouter(envAi);
    const r2 = getRouter(envAi);
    expect(r1).not.toBeNull();
    expect(r2).toBe(r1);
    const custom = JSON.stringify({ master: [{ type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_KEY', model: 'm' }] });
    const r3 = getRouter({ LLM_ROUTES: custom, OPENROUTER_KEY: 'k' });
    expect(r3).not.toBe(r1);
    expect(getRouter({ LLM_ROUTES: custom })).toBeNull();
  });
});
