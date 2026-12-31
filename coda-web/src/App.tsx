import { useEffect } from 'react';
import { useStore, type Tab } from './lib/store';
import { Connect } from './components/Connect';
import { TopBar } from './components/TopBar';
import { Preview } from './components/Preview';
import { Timeline, RangeBar, useTimelineKeys } from './components/Timeline';
import { AgentPanel, Inspector, AssetsPanel, CrewPanel, RenderPanel } from './components/Panels';

const TABS: { id: Tab; label: string }[] = [{ id: 'chat', label: 'Chat' }, { id: 'edit', label: 'Clip' }, { id: 'assets', label: 'Assets' }, { id: 'render', label: 'Render' }];

export default function App() {
  const edl = useStore((s) => s.edl);
  const tab = useStore((s) => s.tab);
  const toast = useStore((s) => s.toast);
  const connect = useStore((s) => s.connect);
  const set = useStore((s) => s.set);
  useTimelineKeys();

  useEffect(() => { // reconnect automatically with the saved connection
    try { const c = JSON.parse(localStorage.getItem('coda.conn') ?? 'null'); if (c?.project && c?.key) void connect(c); } catch { /* ignore */ }
  }, [connect]);

  if (!edl) return <><Connect />{toast && <div className={`toast ${toast.kind}`}>{toast.text}</div>}</>;

  return (
    <div className="app" data-tab={tab}>
      <TopBar />
      <main className="workspace">
        <aside className="left pane" data-pane="chat"><AgentPanel /></aside>
        <section className="center">
          <Preview />
          <RangeBar />
          <Timeline />
        </section>
        <aside className="right pane">
          <div data-pane="edit"><Inspector /></div>
          <div data-pane="render"><RenderPanel /></div>
          <div data-pane="crew" className="crew-pane"><CrewPanel /></div>
          <div data-pane="assets"><AssetsPanel /></div>
        </aside>
      </main>
      <nav className="tabbar" aria-label="Panels">
        {TABS.map((t) => <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => set({ tab: t.id })}>{t.label}</button>)}
      </nav>
      {toast && <div className={`toast ${toast.kind}`} role="status">{toast.text}</div>}
    </div>
  );
}
