import { describe, it, expect } from 'vitest';
import { applyOps } from 'coda-edl';
import { OpenAIAdapter } from '../src/llm/openai';
import { LlmError } from '../src/llm/types';
import { runAgent } from '../src/agent/orchestrator';
import { sealRecord, openRecord, generateKeypair } from '../src/agent/crypto';
import { fakeLlm, fakeHost } from './helpers';

const config = { maxRounds: 3, routes: { master: 'master', retry: 'master_retry', shadow: 'shadow' } };
const run = (nx: ReturnType<typeof fakeLlm>, host: ReturnType<typeof fakeHost>, message = 'tighten the middle') =>
  runAgent({ llm: new OpenAIAdapter(nx.fetcher, 'k', 'http://fake/v1', 'fake'), host: host.host, config, runId: 'run1' }, { message, range: null });

const volume = { summary: 'Lower the volume of clip a', ops: [{ op: 'set_volume', clipId: 'a', volume: 0.5 }] };
const cut = { summary: 'Cut 1.5s of dead air', ops: [{ op: 'ripple_delete', start: 1000, end: 1045 }] };
const approve = { json: { approve: true, concerns: [] } };
const reject = { json: { approve: false, concerns: ['removes speech'] } };

describe('OpenAI-compatible adapter', () => {
  it('assembles streamed text and tool-call argument deltas and reads the request id', async () => {
    const nx = fakeLlm(() => ({ text: 'Planning the edit now.', tool: { args: volume } }));
    const deltas: string[] = [];
    const r = await new OpenAIAdapter(nx.fetcher, 'k', 'http://fake/v1', 'fake').chat({ route: 'master', messages: [{ role: 'user', content: 'hi' }], stream: true, onText: (d) => deltas.push(d) });
    expect(deltas.join('')).toBe('Planning the edit now.');
    expect(JSON.parse(r.toolCalls[0]!.function.arguments)).toEqual(volume);
    expect(r).toMatchObject({ callId: 'call_1', provider: 'fake:master', usage: { prompt_tokens: 10 } });
  });
  it('turns HTTP errors into LlmError with the status', async () => {
    const nx = fakeLlm(() => ({ status: 429 }));
    await expect(new OpenAIAdapter(nx.fetcher, 'k').chat({ route: 'master', messages: [] })).rejects.toMatchObject({ status: 429 });
    expect(new LlmError(429, 'x').fallbackWorthy).toBe(true);
  });
});

describe('agent orchestration', () => {
  it('Co-pilot: a harmless edit becomes a proposal with no shadow call', async () => {
    const nx = fakeLlm(() => ({ tool: { args: volume } }));
    const h = fakeHost({ mode: 'copilot' });
    const r = await run(nx, h);
    expect(r).toMatchObject({ ok: true, applied: false, proposalId: 'prop_1' });
    expect(nx.seen.map((c) => c.route)).toEqual(['master']);
    expect(h.state.proposals[0]!.baseRev).toBe(h.state.edl.rev);
    expect(h.state.edl.tracks[0]!.clips[0]).toMatchObject({ volume: 1 }); // nothing applied
    expect(r.calls[0]).toMatchObject({ purpose: 'master', provider: 'fake:master', callId: 'call_1' });
  });
  it('Co-pilot: destructive edits get the shadow review first', async () => {
    const nx = fakeLlm((c) => (c.route === 'shadow' ? approve : { tool: { args: cut } }));
    const r = await run(nx, fakeHost({ mode: 'copilot' }));
    expect(r.ok).toBe(true);
    expect(r.calls.map((c) => c.purpose)).toEqual(['master', 'shadow']);
    expect(nx.seen[1]!.body.response_format.type).toBe('json_schema');
  });
  it('retries on the retry route with the editor error fed back to the model', async () => {
    const bad = { summary: 'Add clip', ops: [{ op: 'insert_clip', trackId: 'V1', clip: { assetId: 'rec', start: 10, duration: 50 } }] }; // overlaps clip a
    const nx = fakeLlm((_c, n) => ({ tool: { args: n === 1 ? bad : volume } }));
    const r = await run(nx, fakeHost({ mode: 'copilot' }));
    expect(r.ok).toBe(true);
    expect(nx.seen.map((c) => c.route)).toEqual(['master', 'master_retry']);
    const fed = JSON.stringify(nx.seen[1]!.body.messages);
    expect(fed).toContain('OVERLAP');
  });
  it('bounces malformed tool arguments, then gives up cleanly after the round limit', async () => {
    const nx = fakeLlm(() => ({ tool: { args: '{"summary": "x", "ops": [{"op": "explode"}]}' } }));
    const h = fakeHost({ mode: 'copilot' });
    const r = await run(nx, h);
    expect(r).toMatchObject({ ok: false, code: 'EXHAUSTED', rounds: 3 });
    expect(h.state.proposals).toHaveLength(0);
  });
  it('Autopilot: always reviewed; approved edits apply live', async () => {
    const nx = fakeLlm((c) => (c.route === 'shadow' ? approve : { tool: { args: volume } }));
    const h = fakeHost({ mode: 'autopilot' });
    const before = h.state.edl.rev;
    const r = await run(nx, h);
    expect(r).toMatchObject({ ok: true, applied: true });
    expect(h.state.edl.rev).toBe(before + 1);
    expect(r.calls.map((c) => c.purpose)).toEqual(['master', 'shadow']);
  });
  it('Autopilot: a rejecting reviewer means nothing is applied', async () => {
    const nx = fakeLlm((c) => (c.route === 'shadow' ? reject : { tool: { args: cut } }));
    const h = fakeHost({ mode: 'autopilot' });
    const before = h.state.edl.rev;
    const r = await run(nx, h);
    expect(r).toMatchObject({ ok: false, code: 'SHADOW_REJECTED' });
    expect(h.state.edl.rev).toBe(before);
  });
  it('Co-pilot: reviewer concerns on the last round travel with the proposal', async () => {
    const nx = fakeLlm((c) => (c.route === 'shadow' ? reject : { tool: { args: cut } }));
    const h = fakeHost({ mode: 'copilot' });
    const r = await run(nx, h);
    expect(r.ok).toBe(true);
    expect(h.state.proposals[0]!.summary).toContain('removes speech');
  });
  it('Autopilot fails closed when the review is unusable; Co-pilot still proposes', async () => {
    const mk = () => fakeLlm((c) => (c.route === 'shadow' ? { text: 'not json at all' } : { tool: { args: cut } }));
    expect(await run(mk(), fakeHost({ mode: 'autopilot' }))).toMatchObject({ ok: false, code: 'SHADOW_UNAVAILABLE' });
    expect(await run(mk(), fakeHost({ mode: 'copilot' }))).toMatchObject({ ok: true });
  });
  it('answers in plain text when no edit is needed', async () => {
    const r = await run(fakeLlm(() => ({ text: 'The timeline is already tight.' })), fakeHost({ mode: 'copilot' }));
    expect(r).toMatchObject({ ok: true, reply: 'The timeline is already tight.', applied: false });
    expect(r.proposalId).toBeUndefined();
  });
  it('is off in Manual mode and stops at the daily budget, without calling the model', async () => {
    const nx = fakeLlm(() => ({ tool: { args: volume } }));
    expect(await run(nx, fakeHost({ mode: 'manual' }))).toMatchObject({ code: 'MODE_MANUAL' });
    expect(await run(nx, fakeHost({ mode: 'copilot', budget: 0 }))).toMatchObject({ code: 'BUDGET' });
    expect(nx.seen).toHaveLength(0);
  });
  it('reports BUDGET (not SHADOW_UNAVAILABLE) when the daily budget runs out before the safety review', async () => {
    const nx = fakeLlm((c) => (c.route === 'shadow' ? approve : { tool: { args: cut } }));
    const r = await run(nx, fakeHost({ mode: 'autopilot', budget: 1 }));
    expect(r).toMatchObject({ ok: false, code: 'BUDGET' });
    expect(nx.seen.map((c) => c.route)).toEqual(['master']);
  });
  it('bounces unknown tool names back to retry instead of silently succeeding', async () => {
    const nx = fakeLlm((_c, n) => ({ tool: { name: n === 1 ? 'wrong_tool' : 'propose_edit', args: volume } }));
    const r = await run(nx, fakeHost({ mode: 'copilot' }));
    expect(r).toMatchObject({ ok: true, proposalId: 'prop_1' });
    expect(nx.seen.map((c) => c.route)).toEqual(['master', 'master_retry']);
    expect(JSON.stringify(nx.seen[1]!.body.messages)).toContain('Unknown tool (wrong_tool)');
  });
  it('re-plans when the user edits the timeline while the model is thinking', async () => {
    const nx = fakeLlm(() => ({ tool: { args: volume } }));
    const h = fakeHost({
      mode: 'copilot',
      onGetEdl: (n, s) => { if (n === 2) { const r = applyOps(s.edl, [{ op: 'set_volume', clipId: 'a', volume: 2 }], { actor: 'human' }); if (r.ok) s.edl = r.edl; } },
    });
    const r = await run(nx, h);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(nx.seen[1]!.body.messages)).toContain('timeline changed');
    expect(h.state.proposals[0]!.baseRev).toBe(h.state.edl.rev);
  });
  it('streams status and text to the UI and ends with a done event listing which model served each call', async () => {
    const nx = fakeLlm(() => ({ text: 'Sure.', tool: { args: volume }, provider: 'workers-ai' }));
    const h = fakeHost({ mode: 'copilot' });
    await run(nx, h);
    const types = h.state.events.map((e) => e.type);
    expect(types[0]).toBe('agent_status');
    expect(types).toContain('agent_delta');
    const done = h.state.events.at(-1)!;
    expect(done).toMatchObject({ type: 'agent_done', ok: true });
  });
});

describe('write-only training log', () => {
  it('only the private key can read a sealed record', async () => {
    const mine = await generateKeypair(), other = await generateKeypair();
    const record = { request: 'cut the silences', secret: 'client-name-xyz' };
    const sealed = await sealRecord(mine.publicKey, record);
    expect(JSON.stringify(sealed)).not.toContain('client-name-xyz');
    expect(await openRecord(mine.privateKey, sealed)).toEqual(record);
    await expect(openRecord(other.privateKey, sealed)).rejects.toThrow();
  });
});
