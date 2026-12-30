import { useState } from 'react';
import { useStore } from '../lib/store';
import { api, type Mode } from '../lib/api';
import { sampleProposalOps } from '../lib/edl';

const MODES: { id: Mode; label: string }[] = [{ id: 'manual', label: 'Manual' }, { id: 'copilot', label: 'Co-pilot' }, { id: 'autopilot', label: 'Autopilot' }];

export function TopBar() {
  const { edl, mode, status, conn, undoStack, redoStack } = useStore();
  const { setMode, undo, redo, disconnect, simulateProposal, say, setTraining } = useStore();
  const settings = useStore((s) => s.settings);
  const [dev, setDev] = useState(false);
  if (!edl || !conn) return null;
  const render = async () => { const r = await api.compile(conn); say(r.json?.error ?? 'Render started', r.status === 200 ? 'info' : 'error'); };
  const modeIndex = Math.max(0, MODES.findIndex((m) => m.id === mode));
  return (
    <header className="topbar">
      <strong className="brand">coda</strong>
      <span className="mut hide-sm">/ {conn.project}</span>
      <span className="chip mono">rev {edl.rev}</span>
      <span className={`dot ${status === 'online' ? 'on beacon' : status === 'connecting' ? 'warn' : 'off'}`} title={status} />
      <span className="mut hide-sm">{status}</span>
      <span className="grow" />
      <button className="btn sm has-tip" data-tip="Undo · ⌘Z" onClick={() => void undo()} disabled={!undoStack.length}>Undo</button>
      <button className="btn sm has-tip" data-tip="Redo · ⇧⌘Z" onClick={() => void redo()} disabled={!redoStack.length}>Redo</button>
      <div className="seg" role="group" aria-label="Agent mode">
        <div className="seg-pill" style={{ transform: `translateX(${modeIndex * 100}%)` }} aria-hidden="true" />
        {MODES.map((m) => (
          <button key={m.id} type="button" className={mode === m.id ? 'on' : ''} aria-pressed={mode === m.id} onClick={() => void setMode(m.id)}>{m.label}</button>
        ))}
      </div>
      <div className="menu">
        <button className="btn sm" onClick={() => setDev(!dev)}>More</button>
        {dev && (
          <div className="menu-pop" onClick={() => setDev(false)}>
            <button className="btn sm" onClick={() => void simulateProposal(sampleProposalOps(edl))}>Dev: simulate agent proposal</button>
            <div className="train" onClick={(e) => e.stopPropagation()}>
              <span className="train-copy">Contribute agent chats to training<span className="mut"> (encrypted, write-only){settings.trainingAvailable ? '' : ' - not configured on this server'}</span></span>
              <button
                type="button"
                role="switch"
                aria-checked={settings.trainingOptIn}
                aria-label="Contribute agent chats to training"
                className="switch"
                disabled={!settings.trainingAvailable}
                onClick={() => void setTraining(!settings.trainingOptIn)}
              />
            </div>
            <button className="btn sm" onClick={() => void render()}>Render master</button>
            <button className="btn sm" onClick={disconnect}>Disconnect</button>
          </div>
        )}
      </div>
    </header>
  );
}
