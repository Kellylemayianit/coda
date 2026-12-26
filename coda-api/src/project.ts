import { DurableObject } from 'cloudflare:workers';
import {
  applyOps, acceptProposal, previewProposal, createEmptyEdl, diffEdl, Proposal,
  type EDL, type Actor, type ApplyResult, type Changes,
} from 'coda-edl';

export interface Env {
  PROJECT: DurableObjectNamespace<ProjectDO>;
  CODA_API_KEY?: string; CODA_ORIGINS?: string;
  /** Workers AI binding: runs the agent's models and speech-to-text with no API key. */
  AI?: Ai;
  /** Optional Media Transformations binding: extracts the audio track from video files for transcription. */
  MEDIA?: unknown;
  /** JSON overriding which models serve master, master_retry and shadow (see docs/AGENT.md). */
  LLM_ROUTES?: string;
  AGENT_DAILY_CALLS?: string; AGENT_MAX_ROUNDS?: string; ANALYSIS_DAILY?: string;
  /** Public key (base64 SPKI) for the write-only training log. Without it nothing is ever stored for training. */
  CODA_TRAIN_PUBKEY?: string;
  [secret: string]: unknown;
}
export type Mode = 'manual' | 'copilot' | 'autopilot';
export type Fail = { ok: false; error: { code: string; message: string; opIndex: number; currentRev: number }; edl: EDL };
export type Done = { ok: true; rev: number; changes: Changes; edl: EDL };
type Lock = { id: string; owner: string; start: number; end: number; trackIds: string[]; expires: number };
type Session = { sid: string; actor: Actor };

const MAX_REVISIONS = 200;
const LOCK_TTL_DEFAULT = 60_000;
const LOCK_TTL_MAX = 300_000;

/**
 * One Durable Object per project: the single authority for the EDL.
 * It serializes every change, keeps the revision log, enforces the mode, range locks and
 * human-wins conflicts (via coda-edl), and pushes every new revision to all connected clients.
 */
export class ProjectDO extends DurableObject<Env> {
  private edl: EDL | null = null;
  private mode: Mode = 'copilot';

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS revisions (rev INTEGER PRIMARY KEY, ts INTEGER NOT NULL, actor TEXT NOT NULL, label TEXT, ops TEXT NOT NULL, snapshot TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS locks (id TEXT PRIMARY KEY, owner TEXT NOT NULL, t_start INTEGER NOT NULL, t_end INTEGER NOT NULL, track_ids TEXT NOT NULL, expires INTEGER NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS analysis (asset_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, data TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS agent_budget (day TEXT PRIMARY KEY, used INTEGER NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, mode TEXT NOT NULL, message TEXT NOT NULL, reply TEXT NOT NULL, ok INTEGER NOT NULL, proposal_id TEXT, calls TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS training_log (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, sealed TEXT NOT NULL)`);
      const get = (k: string) => sql.exec<{ value: string }>(`SELECT value FROM state WHERE key = ?`, k).toArray()[0]?.value;
      const e = get('edl'); if (e) this.edl = JSON.parse(e) as EDL;
      const m = get('mode'); if (m === 'manual' || m === 'copilot' || m === 'autopilot') this.mode = m;
    });
  }

  // ---------- lifecycle ----------
  exists(): boolean { return this.edl !== null; }

  init(opts: { projectId: string; fps?: { num: number; den: number } }): EDL {
    if (!this.edl) {
      const edl = createEmptyEdl({ id: opts.projectId, fps: opts.fps });
      this.edl = edl;
      this.persist(edl, { actor: 'human', label: 'project created', ops: [] });
    }
    return this.edl;
  }

  getEdl(): EDL | null { return this.edl; }
  getMode(): Mode { return this.mode; }

  setMode(mode: Mode): Mode {
    this.need();
    this.mode = mode;
    this.ctx.storage.sql.exec(`INSERT INTO state(key,value) VALUES('mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, mode);
    this.broadcast({ type: 'mode', mode });
    return mode;
  }

  // ---------- editing ----------
  /** Apply ops as a human or an agent. Agents need baseRev; Co-pilot forces them through proposals; Manual blocks them. */
  submit(req: { ops: unknown[]; actor?: Actor; baseRev?: number; label?: string }): Done | Fail {
    const cur = this.need();
    const actor = req.actor ?? 'human';
    if (actor === 'agent') {
      if (this.mode === 'manual') return this.fail(cur, 'MODE_MANUAL', 'agent edits are disabled in manual mode');
      if (this.mode === 'copilot') return this.fail(cur, 'MODE_REQUIRES_PROPOSAL', 'in co-pilot mode the agent must submit a proposal');
      if (req.baseRev === undefined) return this.fail(cur, 'INVALID_OP', 'agents must send baseRev (the rev they read)');
    }
    return this.finish(cur, applyOps(cur, req.ops, { actor, baseRev: req.baseRev }), actor, req.ops, req.label ?? null);
  }

  // ---------- proposals (Co-pilot) ----------
  propose(input: { baseRev: number; ops: unknown[]; summary?: string }) {
    const cur = this.need();
    if (this.mode === 'manual') return this.fail(cur, 'MODE_MANUAL', 'agent edits are disabled in manual mode');
    const id = `prop_${crypto.randomUUID().slice(0, 8)}`;
    const parsed = Proposal.safeParse({ id, baseRev: input.baseRev, ops: input.ops, summary: input.summary });
    if (!parsed.success) {
      const message = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'proposal'}: ${i.message}`).join('; ');
      return this.fail(cur, 'INVALID_OP', message);
    }
    this.ctx.storage.sql.exec(`INSERT INTO proposals(id, ts, status, data) VALUES(?,?,?,?)`, id, Date.now(), 'pending', JSON.stringify(parsed.data));
    this.broadcast({ type: 'proposal', proposal: parsed.data });
    if (this.mode === 'autopilot') {
      const res = this.accept(id);
      return { ...res, proposalId: id, autoApplied: true as const };
    }
    return { ok: true as const, proposal: parsed.data, autoApplied: false as const, preview: this.preview(id) };
  }

  preview(id: string) {
    const cur = this.need();
    const p = this.loadProposal(id);
    if (!p) return { ok: false as const, error: { code: 'NOT_FOUND', message: `proposal ${id} not found`, opIndex: -1, currentRev: cur.rev } };
    const r = previewProposal(cur, p.proposal);
    return r.ok ? { ok: true as const, status: p.status, diff: r.diff } : { ...r, status: p.status };
  }

  accept(id: string, onlyOps?: number[]): Done | Fail {
    const cur = this.need();
    const p = this.loadProposal(id);
    if (!p) return this.fail(cur, 'NOT_FOUND', `proposal ${id} not found`);
    if (p.status !== 'pending') return this.fail(cur, 'NOT_PENDING', `proposal ${id} is already ${p.status}`);
    if (this.mode === 'manual') return this.fail(cur, 'MODE_MANUAL', 'agent edits are disabled in manual mode');
    const ops = onlyOps ? p.proposal.ops.filter((_, i) => onlyOps.includes(i)) : p.proposal.ops;
    const res = this.finish(cur, acceptProposal(cur, p.proposal, onlyOps), 'agent', ops, `proposal ${id}${p.proposal.summary ? ': ' + p.proposal.summary : ''}`);
    if (res.ok) this.setProposalStatus(id, 'accepted');
    return res;
  }

  reject(id: string): { ok: boolean } {
    const p = this.loadProposal(id);
    if (!p || p.status !== 'pending') return { ok: false };
    this.setProposalStatus(id, 'rejected');
    return { ok: true };
  }

  listProposals(status?: string) {
    const rows = status
      ? this.ctx.storage.sql.exec<{ data: string; status: string }>(`SELECT data, status FROM proposals WHERE status = ? ORDER BY ts DESC LIMIT 50`, status)
      : this.ctx.storage.sql.exec<{ data: string; status: string }>(`SELECT data, status FROM proposals ORDER BY ts DESC LIMIT 50`);
    return rows.toArray().map((r) => ({ ...(JSON.parse(r.data) as object), status: r.status }));
  }

  // ---------- history ----------
  history(since = 0, limit = 50) {
    return this.ctx.storage.sql
      .exec<{ rev: number; ts: number; actor: string; label: string | null; ops: string }>(
        `SELECT rev, ts, actor, label, ops FROM revisions WHERE rev > ? ORDER BY rev ASC LIMIT ?`, since, Math.min(limit, 200))
      .toArray().map((r) => ({ ...r, ops: JSON.parse(r.ops) as unknown[] }));
  }

  /** Undo/redo = restore an earlier snapshot as a NEW revision (history stays linear and auditable). */
  revert(toRev: number, actor: Actor = 'human'): Done | Fail {
    const cur = this.need();
    const row = this.ctx.storage.sql.exec<{ snapshot: string }>(`SELECT snapshot FROM revisions WHERE rev = ?`, toRev).toArray()[0];
    if (!row) return this.fail(cur, 'NOT_FOUND', `revision ${toRev} is not available (last ${MAX_REVISIONS} are kept)`);
    const snap = JSON.parse(row.snapshot) as EDL;
    const newRev = cur.rev + 1;
    const now = new Map<string, { track: string; json: string; modRev: number }>();
    for (const t of cur.tracks) for (const c of t.clips) { const { modRev, ...rest } = c; now.set(c.id, { track: t.id, json: JSON.stringify(rest), modRev }); }
    for (const t of snap.tracks) for (const c of t.clips) {
      const { modRev: _m, ...rest } = c; const prev = now.get(c.id);
      c.modRev = prev && prev.track === t.id && prev.json === JSON.stringify(rest) ? prev.modRev : newRev;
    }
    snap.rev = newRev;
    const d = diffEdl(cur, snap);
    const changes: Changes = { created: d.added.map((x) => x.id), modified: d.changed.map((x) => x.id), deleted: d.removed.map((x) => x.id) };
    return this.finish(cur, { ok: true, edl: snap, rev: newRev, changes }, actor, [], `revert to rev ${toRev}`);
  }

  // ---------- range locks (soft: they stop agent edits, not humans) ----------
  acquireLock(input: { owner: string; start: number; end: number; trackIds?: string[]; ttlMs?: number }): { ok: true; lock: Lock } | { ok: false; error: string } {
    this.need();
    if (!(input.end > input.start && input.start >= 0)) return { ok: false, error: 'lock needs end > start >= 0' };
    const trackIds = input.trackIds ?? [];
    const clash = this.activeLocks().find((l) => l.owner !== input.owner && l.start < input.end && l.end > input.start
      && (l.trackIds.length === 0 || trackIds.length === 0 || l.trackIds.some((t) => trackIds.includes(t))));
    if (clash) return { ok: false, error: `range already locked by ${clash.owner}` };
    const lock: Lock = { id: `lock_${crypto.randomUUID().slice(0, 8)}`, owner: input.owner, start: input.start, end: input.end, trackIds, expires: Date.now() + Math.min(input.ttlMs ?? LOCK_TTL_DEFAULT, LOCK_TTL_MAX) };
    this.ctx.storage.sql.exec(`INSERT INTO locks(id, owner, t_start, t_end, track_ids, expires) VALUES(?,?,?,?,?,?)`, lock.id, lock.owner, lock.start, lock.end, JSON.stringify(lock.trackIds), lock.expires);
    this.broadcast({ type: 'locks', locks: this.activeLocks() });
    return { ok: true, lock };
  }

  releaseLock(id: string): { ok: boolean } {
    const had = this.ctx.storage.sql.exec(`DELETE FROM locks WHERE id = ? RETURNING id`, id).toArray().length > 0;
    if (had) this.broadcast({ type: 'locks', locks: this.activeLocks() });
    return { ok: had };
  }

  listLocks(): Lock[] { return this.activeLocks(); }

  // ---------- WebSocket (hibernation API) ----------
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected a websocket', { status: 400 });
    const edl = this.need();
    const actor: Actor = new URL(req.url).searchParams.get('actor') === 'agent' ? 'agent' : 'human';
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const sid = crypto.randomUUID().slice(0, 8);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ sid, actor } satisfies Session);
    server.send(JSON.stringify({ type: 'hello', sid, mode: this.mode, edl, locks: this.activeLocks() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): void {
    const s = ws.deserializeAttachment() as Session;
    let m: Record<string, any>;
    try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch { ws.send(JSON.stringify({ type: 'error', message: 'invalid JSON' })); return; }
    const reqId = m.reqId;
    const reply = (body: object) => ws.send(JSON.stringify({ reqId, ...body }));
    try {
      switch (m.type) {
        case 'ping': return reply({ type: 'pong' });
        case 'get': return reply({ type: 'edl', edl: this.edl, mode: this.mode });
        case 'ops': return reply({ type: 'result', ...this.submit({ ops: m.ops, actor: s.actor, baseRev: m.baseRev, label: m.label }) });
        case 'lock': return reply({ type: 'lock', ...this.acquireLock({ owner: `${s.actor}:${s.sid}`, start: m.start, end: m.end, trackIds: m.trackIds, ttlMs: m.ttlMs }) });
        case 'unlock': return reply({ type: 'unlock', ...this.releaseLock(String(m.lockId)) });
        default: return reply({ type: 'error', message: `unknown message type ${String(m.type)}` });
      }
    } catch (err) {
      reply({ type: 'error', message: err instanceof Error ? err.message : 'internal error' });
    }
  }

  webSocketClose(ws: WebSocket): void {
    const s = ws.deserializeAttachment() as Session | null;
    if (!s) return;
    const n = this.ctx.storage.sql.exec(`DELETE FROM locks WHERE owner = ? RETURNING id`, `${s.actor}:${s.sid}`).toArray().length;
    if (n) this.broadcast({ type: 'locks', locks: this.activeLocks() });
  }

  webSocketError(ws: WebSocket): void { this.webSocketClose(ws); }

  // ---------- agent support ----------
  /** Count one model call against today's per-project budget. Returns false when the budget is used up. */
  agentSpend(limit: number, bucket = 'agent'): boolean {
    const today = new Date().toISOString().slice(0, 10);
    const day = `${today}:${bucket}`;
    const sql = this.ctx.storage.sql;
    sql.exec(`DELETE FROM agent_budget WHERE substr(day, 1, 10) < ?`, today);
    const used = sql.exec<{ used: number }>(`SELECT used FROM agent_budget WHERE day = ?`, day).toArray()[0]?.used ?? 0;
    if (used >= limit) return false;
    sql.exec(`INSERT INTO agent_budget(day, used) VALUES(?, 1) ON CONFLICT(day) DO UPDATE SET used = used + 1`, day);
    return true;
  }

  // ---------- speech analysis (transcripts, dead air) ----------
  saveAnalysis(assetId: string, data: Record<string, unknown>): void {
    this.ctx.storage.sql.exec(`INSERT INTO analysis(asset_id, ts, data) VALUES(?,?,?) ON CONFLICT(asset_id) DO UPDATE SET ts = excluded.ts, data = excluded.data`, assetId, Date.now(), JSON.stringify(data));
    this.broadcast({ type: 'analysis', assetId, status: data.status });
  }

  /** Summaries (no word-level spans): what the UI and the agent need. */
  listAnalyses(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const r of this.ctx.storage.sql.exec<{ asset_id: string; data: string }>(`SELECT asset_id, data FROM analysis`).toArray()) {
      const { spans: _s, ...summary } = JSON.parse(r.data) as Record<string, unknown>;
      out[r.asset_id] = { ...summary, text: typeof summary.text === 'string' ? summary.text.slice(0, 4000) : undefined };
    }
    return out;
  }

  getTranscript(assetId: string): unknown {
    const r = this.ctx.storage.sql.exec<{ data: string }>(`SELECT data FROM analysis WHERE asset_id = ?`, assetId).toArray()[0];
    return r ? JSON.parse(r.data) : null;
  }

  agentEmit(ev: object): void { this.broadcast(ev); }

  agentTurns(n = 6): { role: 'user' | 'assistant'; content: string }[] {
    const rows = this.ctx.storage.sql.exec<{ message: string; reply: string }>(`SELECT message, reply FROM agent_runs ORDER BY ts DESC LIMIT ?`, n).toArray().reverse();
    return rows.flatMap((r) => [{ role: 'user' as const, content: r.message }, { role: 'assistant' as const, content: r.reply }]);
  }

  recordRun(r: { id: string; mode: string; message: string; reply: string; ok: boolean; proposalId?: string; calls: unknown[] }): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`INSERT OR REPLACE INTO agent_runs(id, ts, mode, message, reply, ok, proposal_id, calls) VALUES(?,?,?,?,?,?,?,?)`,
      r.id, Date.now(), r.mode, r.message, r.reply, r.ok ? 1 : 0, r.proposalId ?? null, JSON.stringify(r.calls));
    sql.exec(`DELETE FROM agent_runs WHERE ts < ?`, Date.now() - 30 * 24 * 3600 * 1000);
  }

  getSettings(): { trainingOptIn: boolean } {
    const v = this.ctx.storage.sql.exec<{ value: string }>(`SELECT value FROM state WHERE key = 'settings'`).toArray()[0]?.value;
    const s = v ? (JSON.parse(v) as { trainingOptIn?: boolean }) : {};
    return { trainingOptIn: s.trainingOptIn === true };
  }

  setSettings(patch: { trainingOptIn?: boolean }): { trainingOptIn: boolean } {
    const next = { ...this.getSettings(), ...patch };
    this.ctx.storage.sql.exec(`INSERT INTO state(key,value) VALUES('settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, JSON.stringify(next));
    return next;
  }

  /** Stores an already-encrypted record. The Worker never holds the key that could read it back. */
  saveTraining(id: string, sealedJson: string): void {
    this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO training_log(id, ts, sealed) VALUES(?,?,?)`, id, Date.now(), sealedJson);
  }

  exportTraining(since = 0, limit = 100): { id: string; ts: number; sealed: unknown }[] {
    return this.ctx.storage.sql.exec<{ id: string; ts: number; sealed: string }>(`SELECT id, ts, sealed FROM training_log WHERE ts > ? ORDER BY ts ASC LIMIT ?`, since, Math.min(limit, 500))
      .toArray().map((r) => ({ id: r.id, ts: r.ts, sealed: JSON.parse(r.sealed) as unknown }));
  }

  /** Deleting a project's training records is the crypto-shredding path for erasure requests. */
  deleteTraining(): { deleted: number } {
    const n = this.ctx.storage.sql.exec(`DELETE FROM training_log RETURNING id`).toArray().length;
    return { deleted: n };
  }

  // ---------- internals ----------
  private need(): EDL {
    if (!this.edl) throw new Error('project not initialised');
    return this.edl;
  }

  private fail(edl: EDL, code: string, message: string): Fail {
    return { ok: false, error: { code, message, opIndex: -1, currentRev: edl.rev }, edl };
  }

  private finish(cur: EDL, r: ApplyResult, actor: Actor, ops: unknown[], label: string | null): Done | Fail {
    if (!r.ok) return { ok: false, error: r.error, edl: cur };
    if (actor === 'agent') {
      const hit = this.lockConflict(cur, r.edl, r.changes);
      if (hit) return this.fail(cur, 'RANGE_LOCKED', hit);
    }
    this.edl = r.edl;
    this.persist(r.edl, { actor, label, ops });
    this.broadcast({ type: 'rev', rev: r.rev, actor, label, changes: r.changes, edl: r.edl });
    return { ok: true, rev: r.rev, changes: r.changes, edl: r.edl };
  }

  private persist(edl: EDL, rev: { actor: string; label: string | null; ops: unknown[] }) {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(`INSERT INTO state(key,value) VALUES('edl',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, JSON.stringify(edl));
      sql.exec(`INSERT INTO revisions(rev, ts, actor, label, ops, snapshot) VALUES(?,?,?,?,?,?)`, edl.rev, Date.now(), rev.actor, rev.label, JSON.stringify(rev.ops), JSON.stringify(edl));
      sql.exec(`DELETE FROM revisions WHERE rev <= ?`, edl.rev - MAX_REVISIONS);
    });
  }

  private broadcast(msg: object) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(data); } catch { /* closed */ } }
  }

  private activeLocks(): Lock[] {
    const sql = this.ctx.storage.sql;
    sql.exec(`DELETE FROM locks WHERE expires < ?`, Date.now());
    return sql.exec<{ id: string; owner: string; t_start: number; t_end: number; track_ids: string; expires: number }>(`SELECT * FROM locks`)
      .toArray().map((r) => ({ id: r.id, owner: r.owner, start: r.t_start, end: r.t_end, trackIds: JSON.parse(r.track_ids) as string[], expires: r.expires }));
  }

  /** An agent change is refused if it touches a clip inside a range a human has locked. */
  private lockConflict(before: EDL, after: EDL, ch: Changes): string | null {
    const locks = this.activeLocks().filter((l) => !l.owner.startsWith('agent:'));
    if (!locks.length) return null;
    const spans: { id: string; trackId: string; start: number; end: number }[] = [];
    const add = (e: EDL, id: string) => { for (const t of e.tracks) for (const c of t.clips) if (c.id === id) spans.push({ id, trackId: t.id, start: c.start, end: c.start + c.duration }); };
    for (const id of ch.modified) { add(before, id); add(after, id); }
    for (const id of ch.deleted) add(before, id);
    for (const id of ch.created) add(after, id);
    for (const s of spans) for (const l of locks) {
      if ((l.trackIds.length === 0 || l.trackIds.includes(s.trackId)) && s.start < l.end && s.end > l.start) {
        return `clip ${s.id} overlaps a range locked by ${l.owner} (${l.start}-${l.end}); try again after it is released`;
      }
    }
    return null;
  }

  private loadProposal(id: string): { proposal: Proposal; status: string } | null {
    const r = this.ctx.storage.sql.exec<{ data: string; status: string }>(`SELECT data, status FROM proposals WHERE id = ?`, id).toArray()[0];
    return r ? { proposal: JSON.parse(r.data) as Proposal, status: r.status } : null;
  }

  private setProposalStatus(id: string, status: 'accepted' | 'rejected') {
    this.ctx.storage.sql.exec(`UPDATE proposals SET status = ? WHERE id = ?`, status, id);
    this.broadcast({ type: 'proposal_status', id, status });
  }
}
