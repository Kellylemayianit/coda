import { describe, it, expect } from 'vitest';
import { createEmptyEdl, applyOps, type EDL } from 'coda-edl';
import { toTimecode, toClock, describeOp, sampleProposalOps, clipAt, pickInsertTrack, displayTracks } from './edl';

const seeded = (): EDL => {
  const e = createEmptyEdl({ id: 'p' });
  const r = applyOps(e, [
    { op: 'add_asset', asset: { id: 'rec', kind: 'video', uri: 'https://x/rec.mp4', durationFrames: 3000 } },
    { op: 'add_asset', asset: { id: 'vox', kind: 'audio', uri: 'https://x/vox.wav', durationFrames: 3000 } },
    { op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start: 0, duration: 900 } },
  ], { actor: 'human' });
  if (!r.ok) throw new Error(r.error.message);
  return r.edl;
};

describe('time helpers', () => {
  it('formats timecodes', () => {
    expect(toTimecode(0, 30)).toBe('00:00:00');
    expect(toTimecode(30 * 75 + 12, 30)).toBe('01:15:12');
    expect(toClock(30 * 75, 30)).toBe('1:15');
  });
});

describe('edl helpers', () => {
  it('finds the clip at the playhead and the right insert track', () => {
    const e = seeded();
    expect(clipAt(e, 10)?.clip.id).toBe('a');
    expect(clipAt(e, 5000)).toBeNull();
    expect(pickInsertTrack(e, e.assets.vox!)?.id).toBe('A1');
    expect(pickInsertTrack(e, e.assets.rec!)?.id).toBe('V1');
  });
  it('draws video tracks above audio', () => {
    expect(displayTracks(seeded()).map((t) => t.id)).toEqual(['V1', 'A1']);
  });
  it('builds a sample proposal that the engine accepts', () => {
    const e = seeded();
    const ops = sampleProposalOps(e);
    expect(ops.length).toBe(2);
    const r = applyOps(e, ops, { actor: 'agent', baseRev: e.rev });
    expect(r.ok).toBe(true);
  });
  it('describes every op in plain words', () => {
    expect(describeOp({ op: 'ripple_delete', start: 30, end: 90 }, 30)).toContain('0:01 to 0:03');
  });
});
