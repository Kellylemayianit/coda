import { create } from 'zustand';
import type { EDL, Op, EdlDiff } from 'coda-edl';
import { api, Live, type Conn, type Lock, type Mode, type Msg, type ProposalRow, type Result } from './api';

export type Tab = 'chat' | 'edit' | 'assets' | 'crew';
export type ThreadItem =
  | { id: string; kind: 'user' | 'agent' | 'event'; text: string; ts: number }
  | { id: string; kind: 'proposal'; proposalId: string; ts: number };
export type Range = { start: number; end: number } | null;

interface State {
  conn: Conn | null;
  status: 'idle' | 'connecting' | 'online' | 'offline';
  edl: EDL | null;
  mode: Mode;
  sid: string;
  proposals: ProposalRow[];
  locks: Lock[];
  thread: ThreadItem[];
  activeProposal: string | null;
  previewDiff: EdlDiff | null;
  selection: string | null;
  playhead: number;
  playing: boolean;
  zoom: number;
  range: Range;
  draft: string;
  tab: Tab;
  toast: { text: string; kind: 'info' | 'error' } | null;
  undoStack: number[];
  redoStack: number[];
  live: Live | null;

  connect(conn: Conn): Promise<void>;
  disconnect(): void;
  submit(ops: Op[], label?: string): Promise<boolean>;
  setMode(m: Mode): Promise<void>;
  undo(): Promise<void>;
  redo(): Promise<void>;
  openProposal(id: string | null): Promise<void>;
  acceptProposal(id: string, onlyOps?: number[]): Promise<void>;
  rejectProposal(id: string): Promise<void>;
  simulateProposal(ops: Op[]): Promise<void>;
  sendToAgent(text: string): Promise<void>;
  lockRange(): Promise<void>;
  say(text: string, kind?: 'info' | 'error'): void;
  set(p: Partial<State>): void;
}

let uid = 0;
const nextId = () => `t${++uid}`;
let toastTimer: number | undefined;

export const useStore = create<State>()((set, get) => {
  const push = (item: Omit<ThreadItem, 'id' | 'ts'> & Record<string, unknown>) =>
    set((s) => ({ thread: [...s.thread.slice(-80), { ...item, id: nextId(), ts: Date.now() } as ThreadItem] }));

  const onMessage = (m: Msg) => {
    const s = get();
    switch (m.type) {
      case 'hello':
        set({ edl: m.edl, mode: m.mode, locks: m.locks, sid: m.sid, undoStack: m.edl.rev > 0 ? [m.edl.rev - 1] : [], redoStack: [] });
        break;
      case 'rev': {
        const reverted = typeof m.label === 'string' && m.label.startsWith('revert to');
        const prev = s.edl?.rev;
        set({
          edl: m.edl,
          ...(reverted || prev === undefined ? {} : { undoStack: [...s.undoStack.slice(-100), prev], redoStack: [] }),
        });
        if (m.actor === 'agent') push({ kind: 'event', text: `Agent changed the timeline (rev ${m.rev})${m.label ? ': ' + m.label : ''}` });
        if (s.activeProposal) void get().openProposal(s.activeProposal);
        break;
      }
      case 'mode': set({ mode: m.mode }); break;
      case 'locks': set({ locks: m.locks }); break;
      case 'proposal':
        set((st) => ({ proposals: st.proposals.some((p) => p.id === m.proposal.id) ? st.proposals : [{ ...m.proposal, status: 'pending' }, ...st.proposals] }));
        push({ kind: 'proposal', proposalId: m.proposal.id });
        void get().openProposal(m.proposal.id);
        break;
      case 'proposal_status':
        set((st) => ({ proposals: st.proposals.map((p) => (p.id === m.id ? { ...p, status: m.status } : p)) }));
        if (get().activeProposal === m.id) set({ activeProposal: null, previewDiff: null });
        break;
    }
  };

  const applyResult = (r: Result, ok_: string): boolean => {
    if (r.ok) { if (ok_) get().say(ok_); return true; }
    if (r.edl) set({ edl: r.edl });
    get().say(`${r.error.code}: ${r.error.message}`, 'error');
    return false;
  };

  return {
    conn: null, status: 'idle', edl: null, mode: 'copilot', sid: '', proposals: [], locks: [], thread: [],
    activeProposal: null, previewDiff: null, selection: null, playhead: 0, playing: false, zoom: 40, range: null,
    draft: '', tab: 'chat', toast: null, undoStack: [], redoStack: [], live: null,

    set: (p) => set(p),

    say(text, kind = 'info') {
      clearTimeout(toastTimer);
      set({ toast: { text, kind } });
      toastTimer = window.setTimeout(() => set({ toast: null }), 4500);
    },

    async connect(conn) {
      get().live?.stop();
      set({ conn, status: 'connecting', thread: [], proposals: [], edl: null });
      const created = await api.create(conn).catch(() => null);
      if (!created || created.status !== 200) {
        set({ status: 'idle', conn: null });
        get().say(created?.status === 401 ? 'Wrong API key.' : created?.status === 503 ? 'Server has no CODA_API_KEY secret set yet.' : 'Could not reach the Coda API.', 'error');
        return;
      }
      localStorage.setItem('coda.conn', JSON.stringify(conn));
      const live = new Live(conn, {
        open: () => { set({ status: 'online' }); void api.proposals(conn).then((r) => r.status === 200 && set({ proposals: r.json.proposals })); },
        close: () => set({ status: 'offline' }),
        message: onMessage,
      });
      set({ live, edl: created.json.edl, mode: created.json.mode });
      live.start();
    },

    disconnect() {
      get().live?.stop();
      localStorage.removeItem('coda.conn');
      set({ conn: null, live: null, edl: null, status: 'idle', thread: [], proposals: [], selection: null });
    },

    async submit(ops, label) {
      const { live, status, conn } = get();
      if (!conn) return false;
      try {
        const r = live && status === 'online'
          ? ((await live.request('ops', { ops, label })) as unknown as Result)
          : ((await api.ops(conn, ops, label)).json as Result);
        return applyResult(r, '');
      } catch (e) {
        get().say(`Edit failed: ${e instanceof Error ? e.message : 'unknown error'}`, 'error');
        return false;
      }
    },

    async setMode(m) {
      const conn = get().conn; if (!conn) return;
      const r = await api.setMode(conn, m);
      if (r.status !== 200) get().say('Could not change mode', 'error');
    },

    async undo() {
      const { conn, edl, undoStack, redoStack } = get();
      if (!conn || !edl || !undoStack.length) return;
      const to = undoStack[undoStack.length - 1]!;
      set({ undoStack: undoStack.slice(0, -1), redoStack: [...redoStack, edl.rev] });
      const r = await api.revert(conn, to);
      if (r.status !== 200) get().say(r.json?.error?.message ?? 'Undo failed', 'error');
    },

    async redo() {
      const { conn, edl, undoStack, redoStack } = get();
      if (!conn || !edl || !redoStack.length) return;
      const to = redoStack[redoStack.length - 1]!;
      set({ redoStack: redoStack.slice(0, -1), undoStack: [...undoStack, edl.rev] });
      const r = await api.revert(conn, to);
      if (r.status !== 200) get().say(r.json?.error?.message ?? 'Redo failed', 'error');
    },

    async openProposal(id) {
      const conn = get().conn;
      if (!conn || !id) { set({ activeProposal: null, previewDiff: null }); return; }
      const r = await api.preview(conn, id);
      if (r.json?.ok) set({ activeProposal: id, previewDiff: r.json.diff });
      else set({ activeProposal: id, previewDiff: null });
    },

    async acceptProposal(id, onlyOps) {
      const conn = get().conn; if (!conn) return;
      const r = await api.accept(conn, id, onlyOps);
      if (r.status === 200) { get().say('Changes applied.'); return; }
      const f = r.json?.error;
      get().say(f ? `${f.code}: ${f.message}` : 'Could not apply', 'error');
      if (r.json?.edl) set({ edl: r.json.edl });
    },

    async rejectProposal(id) {
      const conn = get().conn; if (!conn) return;
      await api.reject(conn, id);
    },

    async simulateProposal(ops) {
      const { conn, edl } = get(); if (!conn || !edl) return;
      if (!ops.length) { get().say('Add a video clip first so there is something to propose.', 'error'); return; }
      const r = await api.propose(conn, edl.rev, ops, 'Simulated agent: tighten the middle and cover the end with B-roll');
      if (r.status !== 200) get().say(r.json?.error?.message ?? 'Proposal failed', 'error');
    },

    async sendToAgent(text) {
      const { conn, range } = get(); if (!conn || !text.trim()) return;
      push({ kind: 'user', text });
      const r = await api.agent(conn, text, range);
      if (r.status === 501) push({ kind: 'event', text: 'The agent is not connected yet (orchestration is the next build step). Use Dev tools, then "Simulate agent proposal", to try the Co-pilot flow.' });
      else if (r.status === 200) push({ kind: 'agent', text: String(r.json?.reply ?? '') });
      else push({ kind: 'event', text: r.json?.error ?? 'Agent request failed' });
    },

    async lockRange() {
      const { live, range } = get();
      if (!live || !range) return;
      const m = await live.request('lock', { start: range.start, end: range.end }).catch(() => null);
      if (m && !m.ok) get().say(String(m.error ?? 'Could not lock'), 'error');
      else get().say('Range locked. The agent will not edit inside it for a minute.');
    },
  };
});

