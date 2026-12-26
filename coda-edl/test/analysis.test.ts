import { describe, it, expect } from 'vitest';
import { applyOps, createEmptyEdl, findPauses, cutsForClip, cutOps, allCuts, timelineEnd, type MediaClip, type EDL } from '../src';

const edlWith = (srcIn = 0, start = 0, duration = 900): { e: EDL; c: MediaClip } => {
  const e = createEmptyEdl({ id: 'p' });
  const r = applyOps(e, [
    { op: 'add_asset', asset: { id: 'rec', kind: 'video', uri: 'https://x/r.mp4', durationFrames: 9000 } },
    { op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start, duration, srcIn } },
  ], { actor: 'human' });
  if (!r.ok) throw new Error(r.error.message);
  return { e: r.edl, c: r.edl.tracks[0]!.clips[0] as MediaClip };
};

describe('findPauses', () => {
  const spans = [{ start: 1.5, end: 2, text: 'hi' }, { start: 2.1, end: 3, text: 'there' }, { start: 5, end: 5.5, text: 'ok' }];
  it('reports leading silence and gaps over the threshold, not short gaps', () => {
    expect(findPauses(spans)).toEqual([{ start: 0, end: 1.5 }, { start: 3, end: 5 }]);
  });
  it('reports trailing silence only when the duration is known', () => {
    expect(findPauses(spans, { durationSec: 9 }).at(-1)).toEqual({ start: 5.5, end: 9 });
    expect(findPauses(spans).at(-1)).toEqual({ start: 3, end: 5 });
  });
  it('reports nothing when there is no speech at all', () => {
    expect(findPauses([], { durationSec: 60 })).toEqual([]);
  });
  it('handles overlapping spans without inventing gaps', () => {
    expect(findPauses([{ start: 0, end: 4, text: 'a' }, { start: 1, end: 2, text: 'b' }, { start: 4.2, end: 5, text: 'c' }])).toEqual([]);
  });
});

describe('cutsForClip', () => {
  it('keeps a little silence on each side and maps source time to timeline frames', () => {
    const { e, c } = edlWith();
    const cuts = cutsForClip(e, c, [{ start: 2, end: 4 }]);
    expect(cuts).toEqual([{ clipId: 'a', start: 68, end: 113, seconds: 1.5 }]);
  });
  it('respects the clip source offset and window', () => {
    const { e, c } = edlWith(300, 600, 300); // shows source 10s-20s at timeline 20s
    expect(cutsForClip(e, c, [{ start: 2, end: 4 }])).toEqual([]);            // outside the window
    const cuts = cutsForClip(e, c, [{ start: 12, end: 15 }]);
    expect(cuts[0]).toMatchObject({ start: 600 + Math.round(2.25 * 30), end: 600 + Math.round(4.75 * 30) });
  });
  it('skips cuts that would be too short', () => {
    const { e, c } = edlWith();
    expect(cutsForClip(e, c, [{ start: 2, end: 2.7 }])).toEqual([]);
  });
});

describe('applying the cuts', () => {
  it('removes exactly the suggested dead air, last-to-first, through the engine', () => {
    const { e } = edlWith();
    const cuts = allCuts(e, { rec: { assetId: 'rec', status: 'ready', pauses: [{ start: 2, end: 4 }, { start: 10, end: 13 }] } });
    expect(cuts).toHaveLength(2);
    const removed = cuts.reduce((n, c) => n + (c.end - c.start), 0);
    const r = applyOps(e, cutOps(cuts), { actor: 'agent', baseRev: e.rev });
    if (!r.ok) throw new Error(r.error.message);
    expect(timelineEnd(r.edl)).toBe(900 - removed);
    expect(r.edl.tracks[0]!.clips.length).toBe(3);
  });
});
