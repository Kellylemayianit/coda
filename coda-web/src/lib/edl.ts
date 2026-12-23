import type { EDL, Clip, Op, Track, Asset } from 'coda-edl';
import { timelineEnd } from 'coda-edl';

export const fpsOf = (e: EDL) => e.fps.num / e.fps.den;
export const secToFrames = (sec: number, fps: number) => Math.max(0, Math.round(sec * fps));
export const clipEnd = (c: Clip) => c.start + c.duration;

/** mm:ss:ff */
export function toTimecode(frames: number, fps: number): string {
  const f = Math.max(0, Math.round(frames));
  const whole = Math.floor(f / fps);
  const ff = f - Math.round(whole * fps);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(whole / 60))}:${pad(whole % 60)}:${pad(Math.max(0, ff))}`;
}
export function toClock(frames: number, fps: number): string {
  const s = Math.max(0, Math.round(frames / fps));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Video tracks are drawn top-down like an NLE (highest index on top), audio below. */
export function displayTracks(e: EDL): Track[] {
  return [...e.tracks.filter((t) => t.kind === 'video').reverse(), ...e.tracks.filter((t) => t.kind === 'audio')];
}

export function timelineLengthFrames(e: EDL, minSeconds = 30): number {
  return Math.max(timelineEnd(e) + Math.round(5 * fpsOf(e)), Math.round(minSeconds * fpsOf(e)));
}

/** The top-most video clip under the playhead (for the preview). */
export function clipAt(e: EDL, frame: number): { clip: Clip; track: Track } | null {
  const videos = e.tracks.filter((t) => t.kind === 'video');
  for (let i = videos.length - 1; i >= 0; i--) {
    const t = videos[i]!;
    const clip = t.clips.find((c) => frame >= c.start && frame < clipEnd(c));
    if (clip) return { clip, track: t };
  }
  return null;
}

/** First track an asset can sit on, matching the engine's kind rules. */
export function pickInsertTrack(e: EDL, asset: Asset): Track | undefined {
  const want = asset.kind === 'audio' ? 'audio' : 'video';
  return e.tracks.find((t) => t.kind === want);
}

export function describeOp(op: Op, fps: number): string {
  const t = (f: number) => toClock(f, fps);
  switch (op.op) {
    case 'ripple_delete': return `cut ${t(op.start)} to ${t(op.end)} and close the gap`;
    case 'insert_clip': return `place ${op.clip.assetId} at ${t(op.clip.start)} on ${op.trackId}`;
    case 'trim_clip': return `trim ${op.clipId} ${op.edge} to ${t(op.frame)}`;
    case 'split_clip': return `split ${op.clipId} at ${t(op.at)}`;
    case 'move_clip': return `move ${op.clipId} to ${t(op.start)}${op.trackId ? ' on ' + op.trackId : ''}`;
    case 'delete_clip': return `delete ${op.clipId}${op.ripple ? ' (ripple)' : ''}`;
    case 'set_volume': return `volume of ${op.clipId} to ${op.volume}`;
    case 'add_gap_fill': return `generate "${op.prompt.slice(0, 40)}" for ${((op.duration) / fps).toFixed(1)}s at ${t(op.start)}`;
    case 'set_gap_fill_prompt': return `new prompt for ${op.clipId}`;
    case 'set_gap_fill_status': return `${op.clipId} ${op.status}`;
    case 'resolve_gap_fill': return `fill ${op.clipId} with ${op.assetId}`;
    case 'add_track': return `add ${op.kind} track ${op.name}`;
    case 'add_marker': return `marker "${op.label}" at ${t(op.frame)}`;
    case 'add_asset': return `register asset ${op.asset.id}`;
  }
}

/** A believable agent proposal built from the current timeline, for trying Co-pilot without an LLM. */
export function sampleProposalOps(e: EDL): Op[] {
  const fps = fpsOf(e);
  const media = e.tracks.flatMap((t) => t.clips.map((c) => ({ c, t }))).filter((x) => x.c.type === 'media' && x.t.kind === 'video');
  const target = media.sort((a, b) => b.c.duration - a.c.duration)[0];
  const ops: Op[] = [];
  const vtrack = e.tracks.find((t) => t.kind === 'video');
  if (target) {
    const cutLen = Math.max(1, Math.round(1.5 * fps));
    const start = target.c.start + Math.round(target.c.duration * 0.4);
    if (target.c.duration > cutLen * 3) ops.push({ op: 'ripple_delete', start, end: start + cutLen });
  }
  if (vtrack) {
    const at = Math.max(0, timelineEnd(e) - Math.round(1.5 * fps) * (ops.length ? 1 : 0));
    ops.push({ op: 'add_gap_fill', trackId: vtrack.id, start: at, duration: Math.round(5 * fps), prompt: 'abstract dashboard timelapse, soft light' });
  }
  return ops;
}
