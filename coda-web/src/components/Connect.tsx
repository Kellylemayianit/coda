import { useState } from 'react';
import { useStore } from '../lib/store';

export function Connect() {
  const saved = (() => { try { return JSON.parse(localStorage.getItem('coda.conn') ?? 'null') as { project: string; key: string } | null; } catch { return null; } })();
  const [project, setProject] = useState(saved?.project ?? 'demo');
  const [key, setKey] = useState(saved?.key ?? '');
  const status = useStore((s) => s.status);
  const connect = useStore((s) => s.connect);
  const busy = status === 'connecting';
  return (
    <div className="connect">
      <form className="card stack" onSubmit={(e) => { e.preventDefault(); void connect({ project: project.trim(), key: key.trim() }); }}>
        <h1>coda</h1>
        <p className="mut">Connect to your Coda API. The key is the CODA_API_KEY secret you set on the Worker. It is stored in this browser only.</p>
        <label className="fld col"><span className="mut">Project</span>
          <input value={project} onChange={(e) => setProject(e.target.value)} pattern="[A-Za-z0-9_\-]{1,64}" required /></label>
        <label className="fld col"><span className="mut">API key</span>
          <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" required /></label>
        <button className="btn go" type="submit" disabled={busy || !key.trim()}>{busy ? <><span className="spin" aria-hidden="true" /> Connecting...</> : 'Open project'}</button>
      </form>
    </div>
  );
}
