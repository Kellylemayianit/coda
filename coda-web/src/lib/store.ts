import { create } from 'zustand';
import type { Analysis, EDL, Op, EdlDiff } from 'coda-edl';
import { api, Live, type Conn, type Lock, type Mode, type Msg, type ProposalRow, type RenderJob, type Result } from './api';

export type Tab = 'chat' | 'edit' | 'assets' | 'render';
export type ThreadItem =
  | { id: string; kind: 'user' | 'agent' | 'event'; text: string; ts: number; runId?: string; served?: string }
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
  agentBusy: boolean;
  agentStatus: string | null;
  analyses: Record<string, Analysis>;
  analyzing: string | null;
  settings: { trainingOptIn: boolean; trainingAvailable: boolean; requireReview: boolean };
  renders: RenderJob[];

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
  setTraining(on: boolean): Promise<void>;
  loadAnalyses(): Promise<void>;
  loadRenders(): Promise<void>;
  startRender(kind: 'preview' | 'master'): Promise<void>;
  approveRender(id: string): Promise<void>;
  cancelRender(id: string): Promise<void>;
  setRequireReview(on: boolean): Promise<void>;
  analyzeAsset(assetId: string): Promise<void>;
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
      case 'agent_status': set({ agentStatus: m.text, agentBusy: true }); break;
      case 'agent_delta':
        set((st) => {
          const id = `stream_${m.runId}`;
          const has = st.thread.some((t) => t.id === id);
          return { thread: has ? st.thread.map((t) => (t.id === id && t.kind === 'agent' ? { ...t, text: t.text + m.text } : t)) : [...st.thread, { id, kind: 'agent', text: m.text, ts: Date.now(), runId: m.runId }] };
        });
        break;
      case 'agent_done': {
        const served = (m.calls as { purpose: string; provider?: string }[]).map((c) => `${c.purpose}: ${c.provider ?? 'unknown'}`).join(', ');
        set((st) => {
          const id = `stream_${m.runId}`;
          const has = st.thread.some((t) => t.id === id);
          const item = { id, kind: 'agent' as const, text: m.reply, ts: Date.now(), runId: m.runId, served };
          return { agentBusy: false, agentStatus: null, thread: has ? st.thread.map((t) => (t.id === id ? item : t)) : [...st.thread, item] };
        });
        break;
      }
      case 'locks': set({ locks: m.locks }); break;
      case 'analysis': void get().loadAnalyses(); void get().loadRenders(); break;
      case 'render': set((st) => ({ renders: st.renders.some((j) => j.id === m.job.id) ? st.renders.map((j) => (j.id === m.job.id ? m.job : j)) : [m.job, ...st.renders] })); break;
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
    agentBusy: false, agentStatus: null, analyses: {}, analyzing: null, settings: { trainingOptIn: false, trainingAvailable: false, requireReview: true }, renders: [],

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
        open: () => { set({ status: 'online' }); void api.settings(conn).then((r) => r.status === 200 && set({ settings: r.json })); void get().loadAnalyses(); void api.proposals(conn).then((r) => r.status === 200 && set({ proposals: r.json.proposals })); },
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
      set({ agentBusy: true, agentStatus: 'Sending...' });
      try {
        const r = await api.agent(conn, text, range);
        if (r.status === 501) push({ kind: 'event', text: 'The agent has no model configured on this server yet. Add the Workers AI binding (or a keyed target in LLM_ROUTES), then redeploy.' });
        else if (r.status !== 200) push({ kind: 'event', text: r.json?.error ?? 'Agent request failed' });
        else if (!get().thread.some((t) => t.kind === 'agent' && t.runId === r.json.runId)) push({ kind: 'agent', text: String(r.json.reply ?? ''), runId: r.json.runId });
      } catch {
        push({ kind: 'event', text: 'Could not reach the agent. Check your connection and try again.' });
      } finally {
        set({ agentBusy: false, agentStatus: null });
      }
    },

    async loadAnalyses() {
      const conn = get().conn; if (!conn) return;
      const r = await api.analyses(conn);
      if (r.status === 200) set({ analyses: r.json.analyses });
    },

    async analyzeAsset(assetId) {
      const conn = get().conn; if (!conn) return;
      set({ analyzing: assetId });
      try {
        const r = await api.analyze(conn, assetId);
        if (r.status === 200) get().say(`Analysis ready: ${r.json.analysis.pauses.length} pauses found.`);
        else get().say(r.json?.error ?? 'Analysis failed', 'error');
      } catch { get().say('Could not reach the server', 'error'); }
      finally { set({ analyzing: null }); await get().loadAnalyses(); }
    },

    async loadRenders() {
      const conn = get().conn; if (!conn) return;
      const r = await api.renders(conn);
      if (r.status === 200) set({ renders: r.json.jobs });
    },

    async startRender(kind) {
      const conn = get().conn; if (!conn) return;
      const r = await api.render(conn, kind);
      if (r.status === 200) {
        const job = r.json.job as RenderJob;
        set((st) => ({ renders: st.renders.some((j) => j.id === job.id) ? st.renders : [job, ...st.renders] }));
        get().say(r.json.reused ? 'The same content was already rendered or queued.' : job.status === 'awaiting_approval' ? 'Master queued. Approve it to start.' : 'Render queued. A runner will pick it up.');
      } else get().say(r.json?.message ?? r.json?.error ?? 'Could not start the render', 'error');
    },

    async approveRender(id) {
      const conn = get().conn; if (!conn) return;
      const r = await api.approveRender(conn, id);
      if (r.status !== 200) get().say(r.json?.message ?? 'Could not approve', 'error');
    },

    async cancelRender(id) {
      const conn = get().conn; if (!conn) return;
      const r = await api.cancelRender(conn, id);
      if (r.status !== 200) get().say(r.json?.message ?? 'Could not cancel', 'error');
    },

    async setRequireReview(on) {
      const conn = get().conn; if (!conn) return;
      const r = await api.setSettings(conn, { requireReview: on });
      if (r.status === 200) set((s) => ({ settings: { ...s.settings, ...r.json } }));
    },

    async setTraining(on) {
      const conn = get().conn; if (!conn) return;
      const r = await api.setSettings(conn, { trainingOptIn: on });
      if (r.status === 200) { set((s) => ({ settings: { ...s.settings, ...r.json } })); get().say(on ? 'Agent chats from this project will be saved encrypted for training.' : 'Training contribution turned off.'); }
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

