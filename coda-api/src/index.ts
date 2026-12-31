import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { ProjectDO, type Env, type Done, type Fail } from './project';
import { getRouter, type LlmEnv } from './llm/config';
import type { AiBinding } from './llm/workersai';
import { runAgent, type AgentHost, type Mode } from './agent/orchestrator';
import { sealRecord } from './agent/crypto';
import { analyzeAsset } from './analysis/analyze';
import { AudioError, type MediaBinding } from './analysis/audio';
import type { Analysis } from 'coda-edl';

export { ProjectDO };

const app = new Hono<{ Bindings: Env }>();
const ProjectId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

// ---- CORS (only for a separately hosted dev frontend; same-origin needs none) ----
app.use('/api/*', async (c, next) => {
  const origins = (c.env.CODA_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!origins.length) return next();
  return cors({ origin: origins, allowHeaders: ['Authorization', 'Content-Type'], allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'] })(c, next);
});

// ---- Auth: one shared API key for now (secret CODA_API_KEY). Replace with real user auth later. ----
async function same(a: string, b: string) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return (crypto.subtle as unknown as { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }).timingSafeEqual(x, y);
}
app.use('/api/*', async (c, next) => {
  if (c.req.method === 'OPTIONS') return next();
  // The render runner has its own token that only works on /runner/ routes; the user key never works there.
  const isRunner = /^\/api\/projects\/[^/]+\/runner\//.test(new URL(c.req.url).pathname);
  const key = isRunner ? c.env.RUNNER_TOKEN : c.env.CODA_API_KEY;
  if (!key) return c.json({ error: `server not configured: set the ${isRunner ? 'RUNNER_TOKEN' : 'CODA_API_KEY'} secret` }, 503);
  const bearer = c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const token = bearer ?? (isRunner ? '' : c.req.query('token')) ?? ''; // ?token= exists only because browsers cannot set headers on WebSockets
  if (!(await same(token, key))) return c.json({ error: 'unauthorized' }, 401);
  return next();
});

app.get('/health', (c) => c.json({ ok: true, name: 'coda-api', version: '0.1.0' }));

const stubFor = (c: Context<{ Bindings: Env }>) => {
  const id = ProjectId.safeParse(c.req.param('id'));
  if (!id.success) return null;
  return { id: id.data, stub: c.env.PROJECT.get(c.env.PROJECT.idFromName(id.data)) };
};
const statusFor = (r: Done | Fail) => (r.ok ? 200 : r.error.code === 'CONFLICT' || r.error.code === 'RANGE_LOCKED' ? 409 : r.error.code === 'NOT_FOUND' ? 404 : 422);
const bad = (c: Context, msg: string, status: 400 | 404 = 400) => c.json({ error: msg }, status);

// ---- project lifecycle ----
app.post('/api/projects/:id', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const body = await c.req.json().catch(() => ({}));
  const fps = z.object({ num: z.number().int().positive(), den: z.number().int().positive() }).optional().safeParse(body?.fps);
  if (!fps.success) return bad(c, 'invalid fps');
  const edl = await p.stub.init({ projectId: p.id, fps: fps.data });
  return c.json({ edl, mode: await p.stub.getMode() });
});

app.get('/api/projects/:id/edl', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const edl = await p.stub.getEdl();
  return edl ? c.json({ edl, mode: await p.stub.getMode() }) : bad(c, 'project not found', 404);
});

// ---- editing (humans and agents; same path as the websocket) ----
const OpsBody = z.object({
  ops: z.array(z.unknown()).min(1).max(200),
  actor: z.enum(['human', 'agent']).default('human'),
  baseRev: z.number().int().nonnegative().optional(),
  label: z.string().max(200).optional(),
});
app.post('/api/projects/:id/ops', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  if (!(await p.stub.exists())) return bad(c, 'project not found', 404);
  const b = OpsBody.safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, b.error.issues[0]?.message ?? 'invalid body');
  const r = await p.stub.submit(b.data);
  return c.json(r, statusFor(r));
});

app.get('/api/projects/:id/history', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const since = Number(c.req.query('since') ?? 0), limit = Number(c.req.query('limit') ?? 50);
  return c.json({ revisions: await p.stub.history(Number.isFinite(since) ? since : 0, Number.isFinite(limit) ? limit : 50) });
});

app.post('/api/projects/:id/revert', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const b = z.object({ toRev: z.number().int().nonnegative(), actor: z.enum(['human', 'agent']).default('human') }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, 'toRev required');
  const r = await p.stub.revert(b.data.toRev, b.data.actor);
  return c.json(r, statusFor(r));
});

app.put('/api/projects/:id/mode', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const b = z.object({ mode: z.enum(['manual', 'copilot', 'autopilot']) }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, 'mode must be manual, copilot or autopilot');
  if (!(await p.stub.exists())) return bad(c, 'project not found', 404);
  return c.json({ mode: await p.stub.setMode(b.data.mode) });
});

// ---- proposals (Co-pilot) ----
app.post('/api/projects/:id/proposals', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  if (!(await p.stub.exists())) return bad(c, 'project not found', 404);
  const b = z.object({ baseRev: z.number().int().nonnegative(), ops: z.array(z.unknown()).min(1).max(200), summary: z.string().max(500).optional() }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, b.error.issues[0]?.message ?? 'invalid body');
  const r = await p.stub.propose(b.data);
  return c.json(r, 'ok' in r && r.ok ? 200 : 422);
});
app.get('/api/projects/:id/proposals', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json({ proposals: await p.stub.listProposals(c.req.query('status') ?? undefined) });
});
app.get('/api/projects/:id/proposals/:pid/preview', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json(await p.stub.preview(c.req.param('pid')));
});
app.post('/api/projects/:id/proposals/:pid/accept', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const b = z.object({ onlyOps: z.array(z.number().int().nonnegative()).optional() }).safeParse(await c.req.json().catch(() => ({})));
  if (!b.success) return bad(c, 'onlyOps must be a list of op indexes');
  const r = await p.stub.accept(c.req.param('pid'), b.data.onlyOps);
  return c.json(r, statusFor(r));
});
app.post('/api/projects/:id/proposals/:pid/reject', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json(await p.stub.reject(c.req.param('pid')));
});

// ---- range locks ----
app.get('/api/projects/:id/locks', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json({ locks: await p.stub.listLocks() });
});
app.post('/api/projects/:id/locks', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const b = z.object({ owner: z.string().min(1).max(64), start: z.number().int().nonnegative(), end: z.number().int().positive(), trackIds: z.array(z.string()).optional(), ttlMs: z.number().int().positive().optional() }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, b.error.issues[0]?.message ?? 'invalid body');
  const r = await p.stub.acquireLock(b.data);
  return c.json(r, r.ok ? 200 : 409);
});
app.delete('/api/projects/:id/locks/:lockId', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json(await p.stub.releaseLock(c.req.param('lockId')));
});

// ---- realtime ----
app.get('/api/projects/:id/ws', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  if (c.req.header('Upgrade') !== 'websocket') return bad(c, 'expected a websocket upgrade');
  if (!(await p.stub.exists())) return bad(c, 'project not found', 404);
  return p.stub.fetch(c.req.raw);
});

// ---- settings (training opt-in) ----
app.get('/api/projects/:id/settings', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json({ ...(await p.stub.getSettings()), trainingAvailable: !!c.env.CODA_TRAIN_PUBKEY });
});
app.put('/api/projects/:id/settings', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const b = z.object({ trainingOptIn: z.boolean().optional(), requireReview: z.boolean().optional() }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, 'trainingOptIn and requireReview must be true or false');
  return c.json(await p.stub.setSettings(b.data));
});
// Ciphertext only. Decryption needs the private key, which never lives in this Worker.
app.get('/api/projects/:id/training-export', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json({ records: await p.stub.exportTraining(Number(c.req.query('since') ?? 0) || 0, Number(c.req.query('limit') ?? 100) || 100) });
});
app.delete('/api/projects/:id/training', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json(await p.stub.deleteTraining());
});

// ---- agent chat: master/shadow orchestration ----
app.post('/api/projects/:id/agent', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  if (!(await p.stub.exists())) return bad(c, 'project not found', 404);
  const body = z.object({
    message: z.string().min(1).max(4000),
    range: z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() }).nullable().optional(),
  }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) return bad(c, body.error.issues[0]?.message ?? 'invalid body');

  let llm;
  try { llm = getRouter(c.env as unknown as LlmEnv); }
  catch (e) { return c.json({ error: `LLM_ROUTES is invalid: ${e instanceof Error ? e.message.slice(0, 200) : 'parse error'}` }, 500); }
  if (!llm) return c.json({ error: 'No model is configured. Add the Workers AI binding ("ai" in wrangler.jsonc) or a keyed OpenAI-compatible target in LLM_ROUTES.' }, 501);

  const runId = `run_${crypto.randomUUID().slice(0, 8)}`;
  const limit = Number(c.env.AGENT_DAILY_CALLS ?? 100) || 100;
  const host: AgentHost = {
    getEdl: async () => (await p.stub.getEdl())!,
    getMode: async () => (await p.stub.getMode()) as Mode,
    getAnalyses: async () => (await p.stub.listAnalyses()) as unknown as Record<string, Analysis>,
    spendCall: () => p.stub.agentSpend(limit),
    emit: (ev) => { void p.stub.agentEmit(ev); },
    propose: async (baseRev, ops, summary) => {
      const r = (await p.stub.propose({ baseRev, ops, summary })) as unknown as {
        ok: boolean; autoApplied?: boolean; proposalId?: string; proposal?: { id: string }; error?: { code: string; message: string };
      };
      if (!r.ok) return { ok: false, applied: false, error: { code: r.error?.code ?? 'ERROR', message: r.error?.message ?? 'unknown' } };
      return { ok: true, applied: r.autoApplied === true, proposalId: r.proposal?.id ?? r.proposalId };
    },
  };
  const mode = (await p.stub.getMode()) as Mode;
  const history = await p.stub.agentTurns(6);
  const result = await runAgent(
    { llm, host, runId, config: { maxRounds: Number(c.env.AGENT_MAX_ROUNDS ?? 3) || 3, routes: { master: 'master', retry: 'master_retry', shadow: 'shadow' } } },
    { message: body.data.message, range: body.data.range ?? null, history },
  );
  await p.stub.recordRun({ id: runId, mode, message: body.data.message, reply: result.reply, ok: result.ok, proposalId: result.proposalId, calls: result.calls });

  // Opt-in, write-only training log: encrypted with a public key before it is stored.
  if (c.env.CODA_TRAIN_PUBKEY && result.calls.length > 0 && (await p.stub.getSettings()).trainingOptIn) {
    try {
      const sealed = await sealRecord(c.env.CODA_TRAIN_PUBKEY, { runId, ts: Date.now(), mode, request: body.data.message, range: body.data.range ?? null, messages: result.messages, outcome: { ok: result.ok, code: result.code, reply: result.reply, ops: result.finalOps, applied: result.applied }, calls: result.calls });
      await p.stub.saveTraining(runId, JSON.stringify(sealed));
    } catch (e) { console.error('training log failed', e instanceof Error ? e.message : e); }
  }
  return c.json({ ok: result.ok, runId, reply: result.reply, code: result.code, proposalId: result.proposalId, applied: result.applied, calls: result.calls }, 200);
});

// ---- speech analysis: transcript and dead air ----
app.get('/api/projects/:id/analysis', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json({ analyses: await p.stub.listAnalyses() });
});
app.get('/api/projects/:id/assets/:assetId/transcript', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const t = await p.stub.getTranscript(c.req.param('assetId'));
  return t ? c.json(t) : bad(c, 'no analysis for this asset yet', 404);
});
app.post('/api/projects/:id/assets/:assetId/analyze', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const edl = await p.stub.getEdl(); if (!edl) return bad(c, 'project not found', 404);
  const asset = edl.assets[c.req.param('assetId')];
  if (!asset) return bad(c, 'asset not found', 404);
  if (asset.kind === 'image') return c.json({ error: 'images have no speech to analyze' }, 422);
  if (!c.env.AI) return c.json({ error: 'Workers AI is not bound on this server (add "ai" to wrangler.jsonc)' }, 501);
  const body = z.object({ minGap: z.number().min(0.3).max(5).optional(), language: z.string().min(2).max(8).optional() }).safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return bad(c, 'minGap must be 0.3 to 5 seconds');
  if (!(await p.stub.agentSpend(Number(c.env.ANALYSIS_DAILY ?? 20) || 20, 'analysis'))) return c.json({ error: "This project has used today's analysis budget." }, 429);
  try {
    const { analysis, normalized } = await analyzeAsset({ AI: c.env.AI as unknown as AiBinding, MEDIA: c.env.MEDIA as MediaBinding | undefined }, asset, body.data);
    await p.stub.saveAnalysis(asset.id, { ...analysis, spans: normalized.spans });
    return c.json({ analysis });
  } catch (e) {
    const message = e instanceof AudioError || e instanceof Error ? e.message.slice(0, 300) : 'analysis failed';
    await p.stub.saveAnalysis(asset.id, { assetId: asset.id, status: 'failed', pauses: [], error: message });
    return c.json({ error: message }, e instanceof AudioError ? 422 : 502);
  }
});

// ---- render jobs (the runner pulls these; see docs/RENDER.md) ----
const jobStatus = (r: { ok: boolean; code?: string }) => (r.ok ? 200 : r.code === 'NOT_FOUND' ? 404 : r.code === 'NOT_OWNER' || r.code === 'CANCELED' ? 409 : 422);
app.post('/api/projects/:id/render', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  if (!(await p.stub.exists())) return bad(c, 'project not found', 404);
  const b = z.object({ kind: z.enum(['preview', 'master']).default('preview'), force: z.boolean().optional() }).safeParse(await c.req.json().catch(() => ({})));
  if (!b.success) return bad(c, 'kind must be preview or master');
  const r = await p.stub.createRender({ ...b.data, by: 'user' });
  return c.json(r, r.ok ? 200 : 422);
});
app.post('/api/projects/:id/compile', async (c) => { // kept for the Narrative API name: compile = queue a master render
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const r = await p.stub.createRender({ kind: 'master', by: 'api' });
  return c.json(r, r.ok ? 200 : 422);
});
app.get('/api/projects/:id/render', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  return c.json({ jobs: await p.stub.listRenders(20) });
});
app.get('/api/projects/:id/render/:jobId', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const j = await p.stub.getRender(c.req.param('jobId'));
  return j ? c.json({ job: j }) : bad(c, 'job not found', 404);
});
app.post('/api/projects/:id/render/:jobId/approve', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const r = await p.stub.approveRender(c.req.param('jobId')); return c.json(r, jobStatus(r));
});
app.post('/api/projects/:id/render/:jobId/cancel', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const r = await p.stub.cancelRender(c.req.param('jobId')); return c.json(r, jobStatus(r));
});

// runner endpoints (RUNNER_TOKEN only)
const RunnerId = z.string().min(1).max(80);
app.post('/api/projects/:id/runner/claim', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  if (!(await p.stub.exists())) return bad(c, 'project not found', 404);
  const b = z.object({ runnerId: RunnerId, leaseSec: z.number().int().min(1).max(600).optional() }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, 'runnerId required');
  const claimed = await p.stub.claimRender(b.data.runnerId, b.data.leaseSec);
  return claimed ? c.json(claimed) : c.body(null, 204);
});
app.post('/api/projects/:id/runner/jobs/:jobId/progress', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const b = z.object({ runnerId: RunnerId, pct: z.number().min(0).max(1), message: z.string().max(200).optional() }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, 'runnerId and pct (0 to 1) required');
  const r = await p.stub.renderProgress(c.req.param('jobId'), b.data.runnerId, b.data.pct, b.data.message); return c.json(r, jobStatus(r));
});
app.post('/api/projects/:id/runner/jobs/:jobId/complete', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const b = z.object({ runnerId: RunnerId, output: z.object({ uri: z.string().min(1).max(2000), bytes: z.number().optional(), durationSec: z.number().optional(), hasAudio: z.boolean().optional() }) }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, 'runnerId and output.uri required');
  const r = await p.stub.completeRender(c.req.param('jobId'), b.data.runnerId, b.data.output); return c.json(r, jobStatus(r));
});
app.post('/api/projects/:id/runner/jobs/:jobId/fail', async (c) => {
  const p = stubFor(c); if (!p) return bad(c, 'invalid project id');
  const b = z.object({ runnerId: RunnerId, error: z.string().max(500), retryable: z.boolean().optional() }).safeParse(await c.req.json().catch(() => null));
  if (!b.success) return bad(c, 'runnerId and error required');
  const r = await p.stub.failRender(c.req.param('jobId'), b.data.runnerId, b.data.error, b.data.retryable); return c.json(r, jobStatus(r));
});

app.notFound((c) => c.json({ error: 'not found' }, 404));
app.onError((err, c) => { console.error(err); return c.json({ error: 'internal error' }, 500); });

export default app;
