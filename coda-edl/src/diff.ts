import type { EDL, Clip } from './schema';

export interface ClipChange { id: string; trackId: string; fields: string[] }
export interface EdlDiff {
  added: { id: string; trackId: string; start: number; duration: number }[];
  removed: { id: string; trackId: string }[];
  changed: ClipChange[];
  /** Net change of the timeline length in frames. */
  runtimeDelta: number;
}

const index = (e: EDL) => {
  const m = new Map<string, { trackId: string; clip: Clip }>();
  for (const t of e.tracks) for (const clip of t.clips) m.set(clip.id, { trackId: t.id, clip });
  return m;
};
const end = (e: EDL) => Math.max(0, ...e.tracks.flatMap((t) => t.clips.map((c) => c.start + c.duration)));

/** Clip-level diff for the review UI ("3 changes ready") and for explaining a proposal to the agent. */
export function diffEdl(before: EDL, after: EDL): EdlDiff {
  const a = index(before), b = index(after);
  const diff: EdlDiff = { added: [], removed: [], changed: [], runtimeDelta: end(after) - end(before) };
  for (const [id, x] of b) {
    const y = a.get(id);
    if (!y) { diff.added.push({ id, trackId: x.trackId, start: x.clip.start, duration: x.clip.duration }); continue; }
    const fields: string[] = [];
    if (x.trackId !== y.trackId) fields.push('track');
    for (const k of ['start', 'duration', 'srcIn', 'volume', 'assetId', 'node'] as const) {
      const l = JSON.stringify((y.clip as Record<string, unknown>)[k]);
      const r = JSON.stringify((x.clip as Record<string, unknown>)[k]);
      if (l !== r) fields.push(k);
    }
    if (fields.length) diff.changed.push({ id, trackId: x.trackId, fields });
  }
  for (const [id, y] of a) if (!b.has(id)) diff.removed.push({ id, trackId: y.trackId });
  return diff;
}
