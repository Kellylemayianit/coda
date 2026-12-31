import { describe, it, expect } from 'vitest';
import { applyOps, createEmptyEdl, compilePlan, type EDL } from '../src';

const build = (ops: unknown[]): EDL => {
  const e = createEmptyEdl({ id: 'p' });
  const r = applyOps(e, [
    { op: 'add_asset', asset: { id: 'rec', kind: 'video', uri: 'https://cdn.example.com/rec.mp4', durationFrames: 9000 } },
    { op: 'add_asset', asset: { id: 'vox', kind: 'audio', uri: 'https://cdn.example.com/vox.wav', durationFrames: 9000 } },
    { op: 'add_asset', asset: { id: 'broll', kind: 'video', uri: 'https://cdn.example.com/b.mp4', durationFrames: 300 } },
    { op: 'add_track', id: 'V2', kind: 'video', name: 'V2' },
    ...ops,
  ], { actor: 'human' });
  if (!r.ok) throw new Error(r.error.message);
  return r.edl;
};

describe('compilePlan', () => {
  const edl = build([
    { op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start: 30, duration: 300, srcIn: 60 } },
    { op: 'insert_clip', trackId: 'A1', clip: { id: 'v', assetId: 'vox', start: 0, duration: 330 } },
    { op: 'insert_clip', trackId: 'V2', clip: { id: 'b', assetId: 'broll', start: 90, duration: 120, srcIn: 0 } },
  ]);
  it('converts frames to seconds, keeps the source offset, and stacks later video tracks on top', () => {
    const { plan, ok, problems } = compilePlan(edl, { quality: 'master' });
    expect(ok).toBe(true); expect(problems).toEqual([]);
    expect(plan).toMatchObject({ width: 1920, height: 1080, durationSec: 11, quality: 'master' });
    expect(plan.video.map((c) => [c.id, c.layer, c.start, c.duration, c.srcIn])).toEqual([['a', 0, 1, 10, 2], ['b', 1, 3, 4, 0]]);
    expect(plan.audio).toHaveLength(1); expect(plan.audio[0]).toMatchObject({ id: 'v', kind: 'audio', start: 0, duration: 11 });
  });
  it('uses small frames for previews and the same hash for the same content on a different revision', () => {
    expect(compilePlan(edl, { quality: 'preview' }).plan).toMatchObject({ width: 854, height: 480 });
    const bumped = { ...edl, rev: edl.rev + 5 };
    expect(compilePlan(bumped, { quality: 'master' }).hash).toBe(compilePlan(edl, { quality: 'master' }).hash);
    expect(compilePlan(edl, { quality: 'preview' }).hash).not.toBe(compilePlan(edl, { quality: 'master' }).hash);
  });
  it('refuses an empty timeline', () => {
    const r = compilePlan(createEmptyEdl({ id: 'x' }), { quality: 'master' });
    expect(r.ok).toBe(false); expect(r.problems[0]!.code).toBe('EMPTY');
  });
  it('flags assets the renderer cannot download', () => {
    const e = build([{ op: 'add_asset', asset: { id: 'local', kind: 'video', uri: 'file:///tmp/x.mp4', durationFrames: 100 } }, { op: 'insert_clip', trackId: 'V1', clip: { id: 'z', assetId: 'local', start: 0, duration: 50 } }]);
    const r = compilePlan(e, { quality: 'master' });
    expect(r.ok).toBe(false); expect(r.problems[0]).toMatchObject({ code: 'BAD_URI', clipId: 'z' });
  });
  it('gap-fills: a master needs them resolved, a preview shows them as black with a warning', () => {
    const pending = build([{ op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start: 0, duration: 100 } }, { op: 'add_gap_fill', trackId: 'V2', id: 'g', start: 30, duration: 60, prompt: 'x' }]);
    expect(compilePlan(pending, { quality: 'master' })).toMatchObject({ ok: false, problems: [{ code: 'GAP_NOT_READY', severity: 'error' }] });
    expect(compilePlan(pending, { quality: 'preview' })).toMatchObject({ ok: true, problems: [{ code: 'GAP_NOT_READY', severity: 'warning' }] });
    const r = applyOps(pending, [{ op: 'resolve_gap_fill', clipId: 'g', assetId: 'broll' }], { actor: 'human' });
    if (!r.ok) throw new Error(r.error.message);
    const done = compilePlan(r.edl, { quality: 'master' });
    expect(done.ok).toBe(true);
    expect(done.plan.video.find((c) => c.id === 'g')).toMatchObject({ fromGapFill: true, srcIn: 0, layer: 1, uri: 'https://cdn.example.com/b.mp4' });
  });
});
