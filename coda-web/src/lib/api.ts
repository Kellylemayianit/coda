import type { EDL, Op, EdlDiff } from 'coda-edl';

export type Mode = 'manual' | 'copilot' | 'autopilot';
export interface Conn { project: string; key: string }
export interface Changes { created: string[]; modified: string[]; deleted: string[] }
export interface Failure { ok: false; error: { code: string; message: string; opIndex: number; currentRev: number }; edl?: EDL }
export interface Success { ok: true; rev: number; changes: Changes; edl: EDL }
export type Result = Success | Failure;
export interface ProposalRow { id: string; baseRev: number; summary?: string; ops: Op[]; status: 'pending' | 'accepted' | 'rejected' }
export interface Lock { id: string; owner: string; start: number; end: number; trackIds: string[]; expires: number }
export type Preview = { ok: true; status: string; diff: EdlDiff } | Failure;
export type Msg = Record<string, any>;

const base = (c: Conn) => `/api/projects/${encodeURIComponent(c.project)}`;

export async function http(c: Conn, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base(c) + path, {
    method,
    headers: { Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, json };
}

export const api = {
  create: (c: Conn) => http(c, 'POST', '', {}),
  setMode: (c: Conn, mode: Mode) => http(c, 'PUT', '/mode', { mode }),
  ops: (c: Conn, ops: Op[], label?: string) => http(c, 'POST', '/ops', { ops, actor: 'human', label }),
  proposals: (c: Conn) => http(c, 'GET', '/proposals'),
  propose: (c: Conn, baseRev: number, ops: Op[], summary: string) => http(c, 'POST', '/proposals', { baseRev, ops, summary }),
  preview: (c: Conn, id: string) => http(c, 'GET', `/proposals/${id}/preview`),
  accept: (c: Conn, id: string, onlyOps?: number[]) => http(c, 'POST', `/proposals/${id}/accept`, { onlyOps }),
  reject: (c: Conn, id: string) => http(c, 'POST', `/proposals/${id}/reject`, {}),
  revert: (c: Conn, toRev: number) => http(c, 'POST', '/revert', { toRev, actor: 'human' }),
  agent: (c: Conn, message: string, range: { start: number; end: number } | null) => http(c, 'POST', '/agent', { message, range }),
  analyses: (c: Conn) => http(c, 'GET', '/analysis'),
  analyze: (c: Conn, assetId: string) => http(c, 'POST', `/assets/${encodeURIComponent(assetId)}/analyze`, {}),
  settings: (c: Conn) => http(c, 'GET', '/settings'),
  setSettings: (c: Conn, trainingOptIn: boolean) => http(c, 'PUT', '/settings', { trainingOptIn }),
  compile: (c: Conn) => http(c, 'POST', '/compile', {}),
};

/** WebSocket client with request/response matching and automatic reconnect. */
export class Live {
  private ws?: WebSocket;
  private pending = new Map<number, (m: Msg) => void>();
  private n = 0;
  private stopped = false;
  private tries = 0;
  private timer?: number;

  constructor(private conn: Conn, private on: { open(): void; close(): void; message(m: Msg): void }) {}

  start() { this.open(); }

  private open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}${base(this.conn)}/ws?token=${encodeURIComponent(this.conn.key)}`);
    this.ws = ws;
    ws.onopen = () => { this.tries = 0; this.on.open(); };
    ws.onmessage = (e) => {
      let m: Msg; try { m = JSON.parse(e.data as string); } catch { return; }
      const cb = m.reqId !== undefined ? this.pending.get(m.reqId) : undefined;
      if (cb) { this.pending.delete(m.reqId); cb(m); }
      this.on.message(m);
    };
    ws.onclose = () => {
      this.on.close();
      if (!this.stopped) this.timer = window.setTimeout(() => this.open(), Math.min(10_000, 500 * 2 ** this.tries++));
    };
  }

  request(type: string, body: object = {}, timeoutMs = 8000): Promise<Msg> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return reject(new Error('offline'));
      const reqId = ++this.n;
      const t = window.setTimeout(() => { this.pending.delete(reqId); reject(new Error('timeout')); }, timeoutMs);
      this.pending.set(reqId, (m) => { clearTimeout(t); resolve(m); });
      this.ws.send(JSON.stringify({ type, reqId, ...body }));
    });
  }

  stop() { this.stopped = true; clearTimeout(this.timer); this.ws?.close(); }
}
