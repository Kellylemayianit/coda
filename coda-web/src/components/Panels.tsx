import { useState } from 'react';
import type { RenderJob } from '../lib/api';
import { cutOps, cutsForClip, type Asset } from 'coda-edl';
import { useStore } from '../lib/store';
import { describeOp, fpsOf, pickInsertTrack, secToFrames, toClock } from '../lib/edl';

// ---------------- Agent / chat ----------------
export function AgentPanel() {
  const { thread, proposals, mode, draft, edl, agentBusy, agentStatus } = useStore();
  const { sendToAgent, set } = useStore();
  const fps = edl ? fpsOf(edl) : 30;
  return (
    <div className="panel">
      <div className="panel-hd"><span>Agent</span><span className="mono mut">{mode === 'copilot' ? 'proposes, you accept' : mode === 'autopilot' ? 'applies live' : 'off'}</span></div>
      <div className="thread">
        {thread.length === 0 && <div className="mut">Ask Coda to tighten, cut or cover a range. Drag on the timeline to select a range first, or use @timeline.</div>}
        {thread.map((t) => {
          if (t.kind === 'proposal') {
            const p = proposals.find((x) => x.id === t.proposalId);
            return p ? <ProposalCard key={t.id} id={p.id} fps={fps} /> : null;
          }
          return <div key={t.id} className={`msg ${t.kind}`}>{t.text}{t.kind === 'agent' && t.served && <div className="mono mut served">served by {t.served}</div>}</div>;
        })}
        {agentBusy && (
          <div className="msg event" aria-live="polite">
            <span className="wave" aria-hidden="true"><i /><i /><i /><i /></span>
            <span>{agentStatus ?? 'Working...'}</span>
          </div>
        )}
      </div>
      <form className="composer" onSubmit={(e) => { e.preventDefault(); const text = draft; set({ draft: '' }); void sendToAgent(text); }}>
        <textarea rows={2} value={draft} placeholder="Ask Coda to edit, find or generate..." onChange={(e) => set({ draft: e.target.value })}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
        <button className="btn go has-tip" data-tip="Send · Enter" type="submit" disabled={!draft.trim() || agentBusy}>Send</button>
      </form>
    </div>
  );
}

function ProposalCard({ id, fps }: { id: string; fps: number }) {
  const p = useStore((s) => s.proposals.find((x) => x.id === id))!;
  const active = useStore((s) => s.activeProposal === id);
  const { openProposal, acceptProposal, rejectProposal } = useStore();
  const [picked, setPicked] = useState<Set<number>>(new Set(p.ops.map((_, i) => i)));
  const pending = p.status === 'pending';
  const all = picked.size === p.ops.length;
  return (
    <div className={`card proposal ${pending ? 'pending' : p.status}`}>
      <div className="card-title">{p.summary ?? 'Proposed changes'} <span className="mono mut">({p.status})</span></div>
      <ul className="oplist">
        {p.ops.map((op, i) => (
          <li key={i}>
            <label>
              {pending && <input type="checkbox" checked={picked.has(i)} onChange={() => setPicked((s) => { const n = new Set(s); n.has(i) ? n.delete(i) : n.add(i); return n; })} />}
              <span className="mono">{describeOp(op, fps)}</span>
            </label>
          </li>
        ))}
      </ul>
      {pending && (
        <div className="row">
          <button className="btn go" onClick={() => void acceptProposal(id, all ? undefined : [...picked])} disabled={!picked.size}>{all ? 'Accept all' : `Accept ${picked.size}`}</button>
          <button className="btn" onClick={() => void openProposal(active ? null : id)}>{active ? 'Hide diff' : 'Show diff'}</button>
          <button className="btn" onClick={() => void rejectProposal(id)}>Reject</button>
        </div>
      )}
    </div>
  );
}

// ---------------- Inspector ----------------
export function Inspector() {
  const edl = useStore((s) => s.edl)!;
  const selection = useStore((s) => s.selection);
  const { submit } = useStore();
  const analyses = useStore((s) => s.analyses);
  const found = selection ? edl.tracks.flatMap((t) => t.clips.map((c) => ({ c, t }))).find((x) => x.c.id === selection) : undefined;
  const fps = fpsOf(edl);
  const assets = Object.values(edl.assets);
  if (!found) return <div className="panel"><div className="panel-hd"><span>Clip</span></div><div className="pad mut">Select a clip to edit it. Drag clips to move them and drag their edges to trim. S splits at the playhead; Delete removes (Shift+Delete closes the gap).</div></div>;
  const { c } = found;
  const num = (label: string, value: number, onCommit: (n: number) => void, step = 1) => (
    <label className="fld"><span className="mut">{label}</span>
      <input className="mono" type="number" step={step} defaultValue={value} key={`${c.id}-${label}-${value}`}
        onBlur={(e) => { const n = Number(e.target.value); if (Number.isFinite(n) && n !== value) onCommit(n); }} /></label>
  );
  return (
    <div className="panel">
      <div className="panel-hd"><span>Clip</span><span className="mono mut">{c.id}</span></div>
      <div className="pad stack">
        {num('Start (frame)', c.start, (n) => void submit([{ op: 'move_clip', clipId: c.id, start: Math.max(0, Math.round(n)) }], 'move clip'))}
        {num('Duration (frames)', c.duration, (n) => void submit([{ op: 'trim_clip', clipId: c.id, edge: 'end', frame: c.start + Math.max(1, Math.round(n)) }], 'trim end'))}
        <div className="fld"><span className="mut">Length</span><span className="mono">{(c.duration / fps).toFixed(2)}s</span></div>
        {c.type === 'media' && <>
          <div className="fld"><span className="mut">Source in</span><span className="mono">{c.srcIn}</span></div>
          {num('Volume (0-4)', c.volume, (n) => void submit([{ op: 'set_volume', clipId: c.id, volume: Math.min(4, Math.max(0, n)) }], 'set volume'), 0.1)}
        </>}
        {c.type === 'media' && (() => {
          const a = analyses[c.assetId];
          if (!a || a.status !== 'ready') return null;
          const cuts = cutsForClip(edl, c, a.pauses);
          const secs = cuts.reduce((n, x) => n + x.seconds, 0);
          return (
            <div className="card">
              <div className="card-title">Dead air</div>
              <div className="mut">{cuts.length ? `${cuts.length} pauses in this clip, ${secs.toFixed(1)}s in total. A quarter second is kept at each end so cuts sound natural.` : 'No pauses long enough to cut in this clip.'}</div>
              {cuts.length > 0 && <button className="btn go sm" style={{ marginTop: 8 }} onClick={() => void submit(cutOps(cuts), `cut ${cuts.length} pauses`)}>Cut dead air ({cuts.length})</button>}
            </div>
          );
        })()}
        {c.type === 'gap_fill' && <>
          <label className="fld col"><span className="mut">Prompt</span>
            <textarea rows={3} defaultValue={c.node.prompt} key={c.node.promptHash}
              onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== c.node.prompt) void submit([{ op: 'set_gap_fill_prompt', clipId: c.id, prompt: v, model: c.node.model }], 'edit gap-fill prompt'); }} /></label>
          <div className="fld"><span className="mut">Status</span><span className="mono">{c.node.status}</span></div>
          <div className="row">
            <button className="btn sm" onClick={() => void submit([{ op: 'set_gap_fill_status', clipId: c.id, status: 'generating' }], 'generating')}>Mark generating</button>
          </div>
          <label className="fld col"><span className="mut">Fill with asset</span>
            <select defaultValue="" onChange={(e) => { if (e.target.value) void submit([{ op: 'resolve_gap_fill', clipId: c.id, assetId: e.target.value }], 'resolve gap-fill'); }}>
              <option value="">Choose...</option>
              {assets.filter((a) => a.kind !== 'audio').map((a) => <option key={a.id} value={a.id}>{a.name ?? a.id}</option>)}
            </select></label>
        </>}
        <div className="row">
          <button className="btn sm" onClick={() => void submit([{ op: 'delete_clip', clipId: c.id, ripple: false }], 'delete clip')}>Delete</button>
          <button className="btn sm" onClick={() => void submit([{ op: 'delete_clip', clipId: c.id, ripple: true }], 'delete clip (ripple)')}>Ripple delete</button>
        </div>
      </div>
    </div>
  );
}

// ---------------- Assets ----------------
export function AssetsPanel() {
  const edl = useStore((s) => s.edl)!;
  const playhead = useStore((s) => s.playhead);
  const { submit, analyzeAsset } = useStore();
  const analyses = useStore((s) => s.analyses);
  const analyzing = useStore((s) => s.analyzing);
  const [f, setF] = useState({ name: '', kind: 'video' as Asset['kind'], uri: '', seconds: '' });
  const fps = fpsOf(edl);
  const assets = Object.values(edl.assets);
  const add = async () => {
    const id = `asset_${Math.random().toString(36).slice(2, 8)}`;
    const dur = Number(f.seconds);
    const ok = await submit([{ op: 'add_asset', asset: { id, kind: f.kind, uri: f.uri.trim(), name: f.name.trim() || undefined, durationFrames: dur > 0 ? secToFrames(dur, fps) : undefined, source: 'upload' } }], 'add asset');
    if (ok) setF({ ...f, name: '', uri: '', seconds: '' });
  };
  const insert = (a: Asset) => {
    const t = pickInsertTrack(edl, a);
    if (!t) return;
    const dur = a.durationFrames ?? secToFrames(5, fps);
    void submit([{ op: 'insert_clip', trackId: t.id, clip: { assetId: a.id, start: Math.round(playhead), duration: dur, srcIn: 0 } }], `insert ${a.name ?? a.id}`);
  };
  return (
    <div className="panel">
      <div className="panel-hd"><span>Assets</span><span className="mono mut">{assets.length}</span></div>
      <div className="pad stack">
        {assets.length === 0 && <div className="mut">No assets yet. Register a media URL below. Uploads, stock search and generation arrive with the asset layer.</div>}
        {assets.map((a) => (
          <div className="card asset" key={a.id}>
            <div><strong>{a.name ?? a.id}</strong> <span className="mono mut">{a.kind}{a.durationFrames ? ` ${toClock(a.durationFrames, fps)}` : ''}</span></div>
            <div className="mono mut ellipsis">{a.uri}</div>
            {analyses[a.id]?.status === 'ready' && <div className="mono mut">transcribed: {analyses[a.id]!.wordCount ?? 0} words, {analyses[a.id]!.pauses.length} pauses</div>}
            {analyses[a.id]?.status === 'failed' && <div className="mono" style={{ color: 'var(--red)' }}>{analyses[a.id]!.error}</div>}
            <div className="row">
              <button className="btn sm" onClick={() => insert(a)}>Insert at playhead</button>
              {a.kind !== 'image' && <button className="btn sm" disabled={analyzing === a.id} onClick={() => void analyzeAsset(a.id)}>{analyzing === a.id ? <><span className="wave" aria-hidden="true"><i /><i /><i /><i /></span> Analyzing...</> : analyses[a.id]?.status === 'ready' ? 'Re-analyze' : 'Transcribe and find dead air'}</button>}
            </div>
          </div>
        ))}
        <form className="card stack" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <div className="card-title">Register an asset</div>
          <input placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Asset['kind'] })}><option value="video">Video</option><option value="audio">Audio</option><option value="image">Image</option></select>
          <input placeholder="https://... media URL" value={f.uri} onChange={(e) => setF({ ...f, uri: e.target.value })} required />
          <input placeholder="Duration in seconds (video/audio)" inputMode="decimal" value={f.seconds} onChange={(e) => setF({ ...f, seconds: e.target.value })} />
          <button className="btn go" type="submit" disabled={!f.uri.trim()}>Add asset</button>
        </form>
      </div>
    </div>
  );
}

// ---------------- Crew (roster preview) ----------------
const CREW = [
  { name: 'Master LLM', role: 'planning and tool calls', on: false },
  { name: 'Shadow LLM', role: 'validates ops', on: false },
  { name: 'Video gen A', role: 'gap-fill clips', on: false },
  { name: 'Video gen B', role: 'gap-fill clips', on: false },
  { name: 'Audio gen A', role: 'voice and sound', on: false },
  { name: 'Audio gen B', role: 'voice and sound', on: false },
];
export function CrewPanel() {
  return (
    <div className="panel">
      <div className="panel-hd"><span>Crew</span><span className="mono mut">6 models</span></div>
      <div className="pad stack">
        {CREW.map((c) => <div key={c.name}><span className={`dot ${c.on ? 'on' : ''}`} />{c.name} <span className="mut">{c.role}</span></div>)}
        <div className="mut">The agent's models are set per role (master, retry, shadow) on the server. This list is a preview; live status comes later.</div>
      </div>
    </div>
  );
}

// ---------------- Render ----------------
const STATUS_LABEL: Record<RenderJob['status'], string> = { awaiting_approval: 'Needs your approval', queued: 'Waiting for a runner', running: 'Rendering', done: 'Done', failed: 'Failed', canceled: 'Canceled' };
const fmtBytes = (n?: number) => (n === undefined ? '' : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function RenderPanel() {
  const renders = useStore((s) => s.renders);
  const review = useStore((s) => s.settings.requireReview);
  const { startRender, approveRender, cancelRender } = useStore();
  return (
    <div className="panel">
      <div className="panel-hd"><span>Render</span><span className="mono mut">{renders.length}</span></div>
      <div className="pad stack">
        <div className="row">
          <button className="btn go" onClick={() => void startRender('preview')}>Preview (480p)</button>
          <button className="btn" onClick={() => void startRender('master')}>Master (1080p){review ? ' - needs approval' : ''}</button>
        </div>
        <div className="mut">A runner program renders the video on your own machine or server and reports back here. If jobs stay on "Waiting for a runner", no runner is connected yet.</div>
        {renders.length === 0 && <div className="mut">No renders yet.</div>}
        {renders.map((j) => (
          <div className={`card job ${j.status}`} key={j.id}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong>{j.kind === 'master' ? 'Master' : 'Preview'}</strong>
              <span className="mono mut">{STATUS_LABEL[j.status]}{j.status === 'running' ? ` ${Math.round(j.progress * 100)}%` : ''}</span>
            </div>
            {(j.status === 'running' || j.status === 'queued') && <div className="bar-track"><div className="bar-fill" style={{ width: `${Math.round(j.progress * 100)}%` }} /></div>}
            {j.message && j.status === 'running' && <div className="mono mut">{j.message}</div>}
            {j.warnings.filter((w) => w.severity === 'warning').map((w, i) => <div key={i} className="mono" style={{ color: 'var(--amber)' }}>{w.message}</div>)}
            {j.error && <div className="mono" style={{ color: 'var(--red)' }}>{j.error}</div>}
            {j.output && (
              <div className="mono mut ellipsis">
                {/^https?:/.test(j.output.uri) ? <a href={j.output.uri} target="_blank" rel="noreferrer">Open the video</a> : j.output.uri}
                {' '}{fmtBytes(j.output.bytes)}{j.output.durationSec ? ` ${j.output.durationSec.toFixed(1)}s` : ''}
              </div>
            )}
            <div className="row">
              {j.status === 'awaiting_approval' && <button className="btn go sm" onClick={() => void approveRender(j.id)}>Approve</button>}
              {['awaiting_approval', 'queued', 'running'].includes(j.status) && <button className="btn sm" onClick={() => void cancelRender(j.id)}>Cancel</button>}
              <span className="mono mut">from revision {j.rev}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
