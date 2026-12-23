import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { ProjectDO, type Env, type Done, type Fail } from './project';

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
  const key = c.env.CODA_API_KEY;
  if (!key) return c.json({ error: 'server not configured: set the CODA_API_KEY secret' }, 503);
  const bearer = c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const token = bearer ?? c.req.query('token') ?? ''; // ?token= exists because browsers cannot set headers on WebSockets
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

// ---- agent chat: placeholder until the Nexura-backed orchestration exists ----
app.post('/api/projects/:id/agent', (c) => c.json({ error: 'agent orchestration not connected yet' }, 501));

// ---- compile: placeholder until the render worker exists ----
app.post('/api/projects/:id/compile', (c) => c.json({ error: 'render worker not connected yet' }, 501));

app.notFound((c) => c.json({ error: 'not found' }, 404));
app.onError((err, c) => { console.error(err); return c.json({ error: 'internal error' }, 500); });

export default app;
