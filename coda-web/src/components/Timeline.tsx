import { useEffect, useMemo, useRef, useState } from 'react';
import type { Clip, Track } from 'coda-edl';
import { useStore } from '../lib/store';
import { clipEnd, displayTracks, fpsOf, timelineLengthFrames, toClock } from '../lib/edl';

type Drag = { clipId: string; mode: 'move' | 'trimStart' | 'trimEnd'; delta: number; trackId: string } | null;
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300];

export function Timeline() {
  const edl = useStore((s) => s.edl)!;
  const { zoom, playhead, selection, range, previewDiff, locks } = useStore();
  const set = useStore((s) => s.set);
  const submit = useStore((s) => s.submit);
  const [drag, setDrag] = useState<Drag>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const fps = fpsOf(edl);
  const px = (frames: number) => (frames / fps) * zoom;
  const totalFrames = timelineLengthFrames(edl);
  const width = px(totalFrames);
  const tracks = displayTracks(edl);

  const ticks = useMemo(() => {
    const step = STEPS.find((s) => s * zoom >= 64) ?? 600;
    return Array.from({ length: Math.floor(totalFrames / fps / step) + 1 }, (_, i) => i * step);
  }, [zoom, totalFrames, fps]);

  const frameFromX = (clientX: number, el: HTMLElement) =>
    Math.max(0, Math.round(((clientX - el.getBoundingClientRect().left) / zoom) * fps));

  // ---- scrubbing on the ruler ----
  const scrub = (e: React.PointerEvent) => {
    const el = rulerRef.current!;
    const go = (x: number) => set({ playhead: frameFromX(x, el), playing: false });
    go(e.clientX);
    const move = (ev: PointerEvent) => go(ev.clientX);
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  // ---- range selection on empty lane space ----
  const laneDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.clip')) return;
    const lane = e.currentTarget;
    const start = frameFromX(e.clientX, lane);
    set({ selection: null, range: null });
    let end = start;
    const move = (ev: PointerEvent) => {
      end = frameFromX(ev.clientX, lane);
      set({ range: { start: Math.min(start, end), end: Math.max(start, end) } });
    };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      if (Math.abs(end - start) < 5) set({ range: null });
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  // ---- clip drag: move, trim start, trim end ----
  const startDrag = (e: React.PointerEvent, clip: Clip, track: Track, mode: NonNullable<Drag>['mode']) => {
    e.stopPropagation();
    set({ selection: clip.id, range: null });
    const x0 = e.clientX;
    let delta = 0, dest = track.id;
    const move = (ev: PointerEvent) => {
      delta = Math.round(((ev.clientX - x0) / zoom) * fps);
      if (mode === 'move') {
        const hit = document.elementsFromPoint(ev.clientX, ev.clientY).find((n) => (n as HTMLElement).dataset?.track) as HTMLElement | undefined;
        dest = hit?.dataset.track ?? track.id;
      }
      setDrag({ clipId: clip.id, mode, delta, trackId: dest });
    };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      setDrag(null);
      if (delta === 0 && dest === track.id) return;
      if (mode === 'move') void submit([{ op: 'move_clip', clipId: clip.id, start: Math.max(0, clip.start + delta), ...(dest !== track.id ? { trackId: dest } : {}) }], 'move clip');
      else if (mode === 'trimStart') void submit([{ op: 'trim_clip', clipId: clip.id, edge: 'start', frame: Math.max(0, clip.start + delta) }], 'trim start');
      else void submit([{ op: 'trim_clip', clipId: clip.id, edge: 'end', frame: clip.start + clip.duration + delta }], 'trim end');
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  const changed = new Set(previewDiff?.changed.map((c) => c.id));
  const removed = new Set(previewDiff?.removed.map((c) => c.id));

  const clipBox = (c: Clip) => {
    let start = c.start, dur = c.duration;
    if (drag?.clipId === c.id) {
      if (drag.mode === 'move') start = Math.max(0, c.start + drag.delta);
      if (drag.mode === 'trimStart') { start = c.start + drag.delta; dur = c.duration - drag.delta; }
      if (drag.mode === 'trimEnd') dur = c.duration + drag.delta;
    }
    return { left: px(start), width: Math.max(4, px(Math.max(1, dur))) };
  };

  return (
    <div className="tl-scroll">
      <div className="tl" style={{ width: width + 76 }}>
        <div className="tl-row">
          <div className="tl-label" />
          <div ref={rulerRef} className="ruler" style={{ width }} onPointerDown={scrub}>
            {ticks.map((t) => <span key={t} className="tick mono" style={{ left: t * zoom }}>{toClock(t * fps, fps)}</span>)}
          </div>
        </div>

        {tracks.map((t) => (
          <div className="tl-row" key={t.id}>
            <div className="tl-label mono">{t.name}</div>
            <div className="lane" data-track={t.id} style={{ width }} onPointerDown={laneDown}>
              {range && <div className="range" style={{ left: px(range.start), width: px(range.end - range.start) }} />}
              {locks.filter((l) => l.trackIds.length === 0 || l.trackIds.includes(t.id)).map((l) => (
                <div key={l.id} className="lockband" style={{ left: px(l.start), width: px(l.end - l.start) }} title={`Locked by ${l.owner}`} />
              ))}
              {t.clips.map((c) => {
                const box = clipBox(c);
                const asset = c.type === 'media' ? edl.assets[c.assetId] : undefined;
                const cls = ['clip', c.type === 'gap_fill' ? `gap ${c.node.status}` : t.kind === 'audio' ? 'audio' : 'video',
                  selection === c.id ? 'sel' : '', changed.has(c.id) ? 'p-change' : '', removed.has(c.id) ? 'p-remove' : ''].join(' ');
                return (
                  <div key={c.id} className={cls} style={box} onPointerDown={(e) => startDrag(e, c, t, 'move')} title={c.id}>
                    <div className="grip l" onPointerDown={(e) => startDrag(e, c, t, 'trimStart')} />
                    <span className="clip-label">{c.type === 'gap_fill' ? `gap-fill (${c.node.status})` : asset?.name ?? c.assetId}</span>
                    <div className="grip r" onPointerDown={(e) => startDrag(e, c, t, 'trimEnd')} />
                  </div>
                );
              })}
              {previewDiff?.added.filter((a) => a.trackId === t.id).map((a) => (
                <div key={a.id} className="clip ghost" style={{ left: px(a.start), width: px(a.duration) }}><span className="clip-label">proposed</span></div>
              ))}
            </div>
          </div>
        ))}

        <div className="playhead" style={{ left: 76 + px(playhead) }} />
      </div>
    </div>
  );
}

/** Floating actions for a selected time range. */
export function RangeBar() {
  const edl = useStore((s) => s.edl)!;
  const range = useStore((s) => s.range);
  const { submit, lockRange, set } = useStore();
  if (!range) return null;
  const fps = fpsOf(edl);
  const label = `${toClock(range.start, fps)} to ${toClock(range.end, fps)}`;
  const ask = (text: string) => set({ draft: `@timeline ${label}: ${text}`, tab: 'chat' });
  return (
    <div className="rangebar">
      <span className="mono mut">{label}</span>
      <button className="btn sm" onClick={() => ask('tighten the pacing')}>Tighten pacing</button>
      <button className="btn sm" onClick={() => ask('add B-roll')}>Add B-roll</button>
      <button className="btn sm" onClick={() => ask('')}>Ask...</button>
      <button className="btn sm" onClick={() => void lockRange()}>Lock</button>
      <button className="btn sm" onClick={() => { void submit([{ op: 'ripple_delete', start: range.start, end: range.end }], 'ripple delete range'); set({ range: null }); }}>Cut range</button>
    </div>
  );
}

export function useTimelineKeys() {
  const s = useStore;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return;
      const st = s.getState();
      if (!st.edl) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.code === 'Space') { e.preventDefault(); st.set({ playing: !st.playing }); }
      else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); void (e.shiftKey ? st.redo() : st.undo()); }
      else if (e.key.toLowerCase() === 's' && !mod && st.selection) void st.submit([{ op: 'split_clip', clipId: st.selection, at: st.playhead }], 'split');
      else if ((e.key === 'Delete' || e.key === 'Backspace') && st.selection) { e.preventDefault(); void st.submit([{ op: 'delete_clip', clipId: st.selection, ripple: e.shiftKey }], 'delete clip'); st.set({ selection: null }); }
      else if (e.key === '=' || e.key === '+') st.set({ zoom: Math.min(400, st.zoom * 1.25) });
      else if (e.key === '-') st.set({ zoom: Math.max(6, st.zoom / 1.25) });
      else if (e.key === 'ArrowLeft') st.set({ playhead: Math.max(0, st.playhead - (e.shiftKey ? 10 : 1)) });
      else if (e.key === 'ArrowRight') st.set({ playhead: st.playhead + (e.shiftKey ? 10 : 1) });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [s]);
}

export { clipEnd };
