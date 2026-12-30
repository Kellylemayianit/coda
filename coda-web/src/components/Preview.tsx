import { useEffect, useRef } from 'react';
import { useStore } from '../lib/store';
import { clipAt, fpsOf, toTimecode } from '../lib/edl';
import { timelineEnd } from 'coda-edl';

export function Preview() {
  const edl = useStore((s) => s.edl)!;
  const { playhead, playing, zoom } = useStore();
  const set = useStore((s) => s.set);
  const vref = useRef<HTMLVideoElement>(null);
  const fps = fpsOf(edl);
  const hit = clipAt(edl, playhead);
  const clip = hit?.clip;
  const assetId = clip?.type === 'media' ? clip.assetId : clip?.type === 'gap_fill' ? clip.node.resolvedAssetId : undefined;
  const asset = assetId ? edl.assets[assetId] : undefined;
  const playable = asset && asset.kind === 'video' && /^https?:/.test(asset.uri);
  const srcIn = clip?.type === 'media' ? clip.srcIn : 0;

  // keep the video element in step with the playhead
  useEffect(() => {
    const v = vref.current;
    if (!v || !clip || !playable) return;
    const target = (playhead - clip.start + srcIn) / fps;
    if (!playing || Math.abs(v.currentTime - target) > 0.35) v.currentTime = target;
    if (playing) void v.play().catch(() => {}); else v.pause();
  }, [playhead, playing, clip?.id]);

  // playback clock
  useEffect(() => {
    if (!playing) return;
    let raf = 0, last = performance.now();
    const end = timelineEnd(edl);
    const tick = (now: number) => {
      const dt = (now - last) / 1000; last = now;
      const next = useStore.getState().playhead + dt * fps;
      if (next >= end) { set({ playhead: end, playing: false }); return; }
      set({ playhead: next });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, fps, edl.rev]);

  return (
    <div className="preview">
      <div className="screen">
        {playable ? <video ref={vref} src={asset.uri} muted playsInline /> : (
          <div className="screen-note mono mut">
            {!clip ? 'No clip at the playhead' : clip.type === 'gap_fill' && !asset ? `Gap-fill (${clip.node.status}): ${clip.node.prompt}` : `${asset?.name ?? assetId}: preview needs an http(s) video URL`}
          </div>
        )}
      </div>
      <div className="transport">
        <button className="btn sm has-tip" data-tip="Play / Pause · Space" onClick={() => set({ playing: !playing })}>{playing ? 'Pause' : 'Play'}</button>
        <span className="mono">{toTimecode(playhead, fps)}</span>
        <span className="mono mut">/ {toTimecode(timelineEnd(edl), fps)}</span>
        <span style={{ flex: 1 }} />
        <button className="btn sm has-tip" data-tip="Zoom out · -" onClick={() => set({ zoom: Math.max(6, zoom / 1.25) })} aria-label="Zoom out">-</button>
        <button className="btn sm has-tip" data-tip="Zoom in · +" onClick={() => set({ zoom: Math.min(400, zoom * 1.25) })} aria-label="Zoom in">+</button>
      </div>
    </div>
  );
}
