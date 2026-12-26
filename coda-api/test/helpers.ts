import { applyOps, createEmptyEdl, type EDL, type Op } from 'coda-edl';
import type { Fetcher } from '../src/llm/openai';
import type { AgentHost, AgentEvent, Mode } from '../src/agent/orchestrator';

export type Reply = { text?: string; tool?: { name?: string; args: unknown | string }; json?: unknown; provider?: string; status?: number };
export type Seen = { route: string; stream: boolean; body: any; headers: Record<string, string> };

/** A scripted stand-in for an OpenAI-compatible /chat/completions, in both streaming and plain mode. */
export function fakeLlm(script: (call: Seen, n: number) => Reply) {
  const seen: Seen[] = [];
  const fetcher: Fetcher = {
    async fetch(_url: string, init?: RequestInit) {
      const body = JSON.parse(String(init?.body));
      const call: Seen = { route: body.model, stream: !!body.stream, body, headers: init?.headers as Record<string, string> };
      seen.push(call);
      const r = script(call, seen.length);
      if (r.status && r.status >= 400) return new Response('upstream error', { status: r.status });
      const headers = { 'content-type': call.stream ? 'text/event-stream' : 'application/json', 'x-request-id': `call_${seen.length}` };
      const argStr = r.tool ? (typeof r.tool.args === 'string' ? r.tool.args : JSON.stringify(r.tool.args)) : '';
      const text = r.json !== undefined ? JSON.stringify(r.json) : r.text ?? '';
      if (!call.stream) {
        const message: any = { role: 'assistant', content: text || null };
        if (r.tool) message.tool_calls = [{ id: 'tc1', type: 'function', function: { name: r.tool.name ?? 'propose_edit', arguments: argStr } }];
        return new Response(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { headers });
      }
      const chunks: string[] = [];
      if (text) for (let i = 0; i < text.length; i += 7) chunks.push(JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 7) } }] }));
      if (r.tool) {
        chunks.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: r.tool.name ?? 'propose_edit', arguments: '' } }] } }] }));
        for (let i = 0; i < argStr.length; i += 11) chunks.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: argStr.slice(i, i + 11) } }] } }] }));
      }
      chunks.push(JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      return new Response(chunks.map((c) => `data: ${c}\n\n`).join('') + 'data: [DONE]\n\n', { headers });
    },
  };
  return { fetcher, seen };
}

export function seededEdl(): EDL {
  const e = createEmptyEdl({ id: 'p1' });
  const r = applyOps(e, [
    { op: 'add_asset', asset: { id: 'rec', kind: 'video', uri: 'https://x/rec.mp4', durationFrames: 6000, name: 'Screen recording' } },
    { op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start: 0, duration: 3000 } },
  ], { actor: 'human' });
  if (!r.ok) throw new Error(r.error.message);
  return r.edl;
}

/** In-memory host that behaves like the Durable Object: Co-pilot makes a proposal, Autopilot applies it. */
export function fakeHost(opts: { mode: Mode; budget?: number; onGetEdl?: (n: number, state: { edl: EDL }) => void }) {
  const state = { edl: seededEdl(), mode: opts.mode, spent: 0, proposals: [] as { id: string; ops: Op[]; summary: string; baseRev: number }[], events: [] as AgentEvent[], getEdlCalls: 0 };
  const host: AgentHost = {
    async getEdl() { state.getEdlCalls++; opts.onGetEdl?.(state.getEdlCalls, state); return structuredClone(state.edl); },
    async getMode() { return state.mode; },
    async spendCall() { if (state.spent >= (opts.budget ?? 100)) return false; state.spent++; return true; },
    emit(ev) { state.events.push(ev); },
    async propose(baseRev, ops, summary) {
      const id = `prop_${state.proposals.length + 1}`;
      if (state.mode === 'autopilot') {
        const r = applyOps(state.edl, ops, { actor: 'agent', baseRev });
        if (!r.ok) return { ok: false, applied: false, error: { code: r.error.code, message: r.error.message } };
        state.edl = r.edl; return { ok: true, applied: true, proposalId: id };
      }
      state.proposals.push({ id, ops, summary, baseRev });
      return { ok: true, applied: false, proposalId: id };
    },
  };
  return { host, state };
}
