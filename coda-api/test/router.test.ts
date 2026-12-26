import { describe, it, expect } from 'vitest';
import { LlmRouter, type Target } from '../src/llm/router';
import { LlmError, type ChatRequest, type LlmPort } from '../src/llm/types';

const ok = (text: string): LlmPort => ({ chat: async (r) => ({ text, toolCalls: [], provider: `ok:${r.model}` }) });
const failing = (status: number, retryAfterSec?: number): LlmPort => ({ chat: async () => { throw new LlmError(status, `boom ${status}`, retryAfterSec); } });
const t = (key: string, adapter: LlmPort, rpm?: number): Target => ({ key, adapter, model: key, rpm });
const req: ChatRequest = { route: 'master', messages: [] };

describe('LlmRouter', () => {
  it('falls through to the next model on 429, 5xx, 404 and 400', async () => {
    for (const status of [429, 500, 404, 400]) {
      const r = new LlmRouter({ master: [t('a', failing(status)), t('b', ok('hello'))] });
      expect((await r.chat(req)).text).toBe('hello');
    }
  });
  it('remembers a cooldown, so the failing model is not asked again straight away', async () => {
    let aCalls = 0;
    const a: LlmPort = { chat: async () => { aCalls++; throw new LlmError(429, 'slow down', 60); } };
    let now = 1_000_000;
    const r = new LlmRouter({ master: [t('a', a), t('b', ok('x'))] }, { now: () => now });
    await r.chat(req); await r.chat(req); await r.chat(req);
    expect(aCalls).toBe(1);
    now += 61_000;
    await r.chat(req);
    expect(aCalls).toBe(2);
  });
  it('honours a per-model requests-per-minute limit', async () => {
    let aCalls = 0;
    const a: LlmPort = { chat: async () => { aCalls++; return { text: 'a', toolCalls: [] }; } };
    let now = 0;
    const r = new LlmRouter({ master: [t('a', a, 2), t('b', ok('b'))] }, { now: () => now });
    const texts = [(await r.chat(req)).text, (await r.chat(req)).text, (await r.chat(req)).text];
    expect(texts).toEqual(['a', 'a', 'b']);
    now += 61_000;
    expect((await r.chat(req)).text).toBe('a');
  });
  it('never switches model after text was already streamed to the user', async () => {
    const half: LlmPort = { chat: async (r) => { r.onText?.('partial'); throw new LlmError(500, 'dropped'); } };
    const r = new LlmRouter({ master: [t('a', half), t('b', ok('b'))] });
    await expect(r.chat({ ...req, stream: true, onText: () => {} })).rejects.toBeInstanceOf(LlmError);
  });
  it('reports every failure when all models fail, and rejects unknown routes', async () => {
    const r = new LlmRouter({ master: [t('a', failing(500)), t('b', failing(429))] });
    await expect(r.chat(req)).rejects.toThrow(/a: .*boom 500.*b: .*boom 429/);
    await expect(r.chat({ ...req, route: 'nope' })).rejects.toMatchObject({ status: 404 });
  });
  it('does not fall back on errors that are not about the model (e.g. 401)', async () => {
    const r = new LlmRouter({ master: [t('a', failing(401)), t('b', ok('b'))] });
    await expect(r.chat(req)).rejects.toMatchObject({ status: 401 });
  });
  it('fills in a call id and provider label', async () => {
    const res = await new LlmRouter({ master: [t('a', { chat: async () => ({ text: 'x', toolCalls: [] }) })] }).chat(req);
    expect(res.callId).toMatch(/^call_/); expect(res.provider).toBe('a');
  });
});
