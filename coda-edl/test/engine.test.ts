import { describe, it, expect } from 'vitest';
import { applyOps, createEmptyEdl, diffEdl, previewProposal, acceptProposal, EDL, promptHash, timelineEnd, type EDL as Edl, type Op } from '../src';

const base = (): Edl => {
  const e = createEmptyEdl({ id: 'p1' });
  e.assets.rec = { id: 'rec', kind: 'video', uri: 'r2://rec.mp4', durationFrames: 3000, source: 'upload' };
  e.assets.vox = { id: 'vox', kind: 'audio', uri: 'r2://vox.wav', durationFrames: 3000, source: 'upload' };
  e.assets.broll = { id: 'broll', kind: 'video', uri: 'pixabay://1', durationFrames: 300, source: 'stock' };
  return e;
};
const human = { actor: 'human' as const };
const ok = (e: Edl, ops: Op[] | unknown[], ctx: Parameters<typeof applyOps>[2] = human) => {
  const r = applyOps(e, ops, ctx);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.edl;
};
const ins = (id: string, start: number, duration: number, srcIn = 0) =>
  ({ op: 'insert_clip', trackId: 'V1', clip: { id, assetId: 'rec', start, duration, srcIn } }) as const;

describe('insert / invariants', () => {
  it('inserts, bumps rev once per batch, validates against the schema', () => {
    const e = ok(base(), [ins('a', 0, 100), ins('b', 100, 50)]);
    expect(e.rev).toBe(1);
    expect(EDL.safeParse(e).success).toBe(true);
    expect(e.tracks[0]!.clips.map((c) => c.id)).toEqual(['a', 'b']);
  });
  it('rejects overlap, wrong track kind, reading past the source, unknown asset', () => {
    const e = ok(base(), [ins('a', 0, 100)]);
    const code = (ops: unknown[]) => { const r = applyOps(e, ops, human); return r.ok ? 'OK' : r.error.code; };
    expect(code([ins('x', 50, 100)])).toBe('OVERLAP');
    expect(code([{ op: 'insert_clip', trackId: 'A1', clip: { assetId: 'rec', start: 0, duration: 10 } }])).toBe('KIND_MISMATCH');
    expect(code([ins('x', 200, 100, 2950)])).toBe('OUT_OF_RANGE');
    expect(code([{ op: 'insert_clip', trackId: 'V1', clip: { assetId: 'nope', start: 200, duration: 10 } }])).toBe('ASSET_NOT_FOUND');
    expect(code([ins('a', 500, 10)])).toBe('DUPLICATE_ID');
  });
  it('validates raw model output instead of trusting it', () => {
    const r = applyOps(base(), [{ op: 'explode_timeline' }], human);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_OP');
  });
  it('is atomic: a failing op leaves the original EDL untouched', () => {
    const e = ok(base(), [ins('a', 0, 100)]);
    const snapshot = JSON.stringify(e);
    const r = applyOps(e, [ins('b', 100, 50), ins('c', 120, 50)], human);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.opIndex).toBe(1);
    expect(JSON.stringify(e)).toBe(snapshot);
  });
});

describe('assets', () => {
  it('add_asset goes through the same op path and rejects duplicates', () => {
    const e = ok(createEmptyEdl({ id: 'p' }), [{ op: 'add_asset', asset: { id: 'x', kind: 'video', uri: 'u', durationFrames: 100 } }]);
    expect(e.assets.x).toMatchObject({ source: 'upload' });
    const r = applyOps(e, [{ op: 'add_asset', asset: { id: 'x', kind: 'audio', uri: 'u' } }], human);
    expect(r.ok === false && r.error.code).toBe('DUPLICATE_ID');
  });
});

describe('trim / split / move / delete', () => {
  it('trims the start edge and advances the source in-point', () => {
    const e = ok(base(), [ins('a', 100, 100, 50), { op: 'trim_clip', clipId: 'a', edge: 'start', frame: 130 }]);
    const c = e.tracks[0]!.clips[0]!;
    expect(c).toMatchObject({ start: 130, duration: 70, srcIn: 80 });
  });
  it('trims the end edge and refuses to extend past the source', () => {
    const e = ok(base(), [ins('a', 0, 100, 2900)]);
    const r = applyOps(e, [{ op: 'trim_clip', clipId: 'a', edge: 'end', frame: 200 }], human);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('OUT_OF_RANGE');
  });
  it('splits into two contiguous clips that read contiguous source', () => {
    const e = ok(base(), [ins('a', 0, 100, 10), { op: 'split_clip', clipId: 'a', at: 40, newClipId: 'a2' }]);
    const [l, r] = e.tracks[0]!.clips;
    expect(l).toMatchObject({ id: 'a', start: 0, duration: 40, srcIn: 10 });
    expect(r).toMatchObject({ id: 'a2', start: 40, duration: 60, srcIn: 50 });
  });
  it('moves across tracks of the same kind only', () => {
    const e = ok(base(), [{ op: 'add_track', id: 'V2', kind: 'video', name: 'V2' }, ins('a', 0, 100)]);
    const moved = ok(e, [{ op: 'move_clip', clipId: 'a', start: 20, trackId: 'V2' }]);
    expect(moved.tracks.find((t) => t.id === 'V2')!.clips[0]).toMatchObject({ id: 'a', start: 20 });
    const bad = applyOps(e, [{ op: 'move_clip', clipId: 'a', start: 0, trackId: 'A1' }], human);
    expect(bad.ok).toBe(false);
  });
  it('delete with ripple closes the gap on that track', () => {
    const e = ok(base(), [ins('a', 0, 100), ins('b', 100, 50), ins('c', 150, 50)]);
    const out = ok(e, [{ op: 'delete_clip', clipId: 'b', ripple: true }]);
    expect(out.tracks[0]!.clips.map((c) => [c.id, c.start])).toEqual([['a', 0], ['c', 100]]);
  });
});

describe('ripple_delete', () => {
  it('cuts the middle of a clip into two clips with correct source offsets', () => {
    const e = ok(base(), [ins('a', 0, 300, 0)]);
    const out = ok(e, [{ op: 'ripple_delete', start: 100, end: 160 }]);
    const [l, r] = out.tracks[0]!.clips;
    expect(l).toMatchObject({ id: 'a', start: 0, duration: 100, srcIn: 0 });
    expect(r).toMatchObject({ start: 100, duration: 140, srcIn: 160 });
    expect(timelineEnd(out)).toBe(240);
  });
  it('removes whole clips, trims straddlers, shifts later clips, and keeps tracks in sync', () => {
    const e = ok(base(), [
      ins('a', 0, 100), ins('b', 100, 100), ins('c', 200, 100),
      { op: 'insert_clip', trackId: 'A1', clip: { id: 'v', assetId: 'vox', start: 0, duration: 300 } },
    ]);
    const out = ok(e, [{ op: 'ripple_delete', start: 80, end: 220 }]);
    const v1 = out.tracks[0]!.clips;
    expect(v1.map((c) => [c.id, c.start, c.duration])).toEqual([['a', 0, 80], ['c', 80, 80]]);
    expect(v1[1]!.type === 'media' && v1[1]!.srcIn).toBe(20);
    expect(timelineEnd(out)).toBe(160);
    expect(out.tracks[1]!.clips.length).toBe(2); // the voice clip was cut the same way
  });
  it('supports limiting the cut to chosen tracks', () => {
    const e = ok(base(), [ins('a', 0, 100), { op: 'insert_clip', trackId: 'A1', clip: { id: 'v', assetId: 'vox', start: 0, duration: 100 } }]);
    const out = ok(e, [{ op: 'ripple_delete', start: 20, end: 40, trackIds: ['V1'] }]);
    expect(out.tracks[1]!.clips[0]!.duration).toBe(100);
  });
});

describe('human wins on conflict', () => {
  it('rejects an agent op on a clip a human changed after the agent read the timeline', () => {
    let e = ok(base(), [ins('a', 0, 100)]);                    // rev 1: agent reads here
    const agentBase = e.rev;
    e = ok(e, [{ op: 'trim_clip', clipId: 'a', edge: 'end', frame: 80 }]); // rev 2: human edit
    const stale = applyOps(e, [{ op: 'set_volume', clipId: 'a', volume: 0.5 }], { actor: 'agent', baseRev: agentBase });
    expect(stale.ok).toBe(false);
    if (!stale.ok) { expect(stale.error.code).toBe('CONFLICT'); expect(stale.error.currentRev).toBe(2); }
    const fresh = applyOps(e, [{ op: 'set_volume', clipId: 'a', volume: 0.5 }], { actor: 'agent', baseRev: 2 });
    expect(fresh.ok).toBe(true);
  });
  it('lets an agent batch touch the same clip repeatedly, and use clips it just created', () => {
    const e = ok(base(), [ins('a', 0, 100)]);
    const r = applyOps(e, [
      { op: 'set_volume', clipId: 'a', volume: 0.5 },
      { op: 'split_clip', clipId: 'a', at: 50, newClipId: 'a2' },
      { op: 'set_volume', clipId: 'a2', volume: 0.2 },
    ], { actor: 'agent', baseRev: e.rev });
    expect(r.ok).toBe(true);
  });
  it('reports a deleted target as CLIP_NOT_FOUND so the agent re-reads', () => {
    let e = ok(base(), [ins('a', 0, 100)]);
    const baseRev = e.rev;
    e = ok(e, [{ op: 'delete_clip', clipId: 'a' }]);
    const r = applyOps(e, [{ op: 'set_volume', clipId: 'a', volume: 1 }], { actor: 'agent', baseRev });
    expect(r.ok === false && r.error.code).toBe('CLIP_NOT_FOUND');
  });
  it('rejects a stale ripple_delete when any affected clip changed', () => {
    let e = ok(base(), [ins('a', 0, 100), ins('b', 100, 100)]);
    const baseRev = e.rev;
    e = ok(e, [{ op: 'set_volume', clipId: 'b', volume: 0.3 }]);
    const r = applyOps(e, [{ op: 'ripple_delete', start: 50, end: 150 }], { actor: 'agent', baseRev });
    expect(r.ok === false && r.error.code).toBe('CONFLICT');
  });
});

describe('gap-fill nodes', () => {
  it('lifecycle: add, generating, resolve; same prompt gives the same cache key', () => {
    let e = ok(base(), [{ op: 'add_gap_fill', trackId: 'V1', id: 'g1', start: 0, duration: 150, prompt: 'abstract dashboard timelapse', model: 'wan' }]);
    const g = () => e.tracks[0]!.clips[0]!;
    expect((g() as any).node.promptHash).toBe(promptHash('abstract dashboard timelapse ', 'wan'));
    e = ok(e, [{ op: 'set_gap_fill_status', clipId: 'g1', status: 'generating' }]);
    e = ok(e, [{ op: 'resolve_gap_fill', clipId: 'g1', assetId: 'broll' }]);
    expect((g() as any).node).toMatchObject({ status: 'ready', resolvedAssetId: 'broll' });
  });
  it('changing the prompt resets the node (idempotent regenerate) and gap-fills cannot be split', () => {
    let e = ok(base(), [{ op: 'add_gap_fill', trackId: 'V1', id: 'g1', start: 0, duration: 150, prompt: 'one' }, { op: 'resolve_gap_fill', clipId: 'g1', assetId: 'broll' }]);
    e = ok(e, [{ op: 'set_gap_fill_prompt', clipId: 'g1', prompt: 'two' }]);
    const node = (e.tracks[0]!.clips[0] as any).node;
    expect(node.status).toBe('pending');
    expect(node.resolvedAssetId).toBeUndefined();
    const r = applyOps(e, [{ op: 'split_clip', clipId: 'g1', at: 50 }], human);
    expect(r.ok === false && r.error.code).toBe('INVALID_OP');
  });
  it('gap-fills stay on video tracks', () => {
    const r = applyOps(base(), [{ op: 'add_gap_fill', trackId: 'A1', start: 0, duration: 10, prompt: 'x' }], human);
    expect(r.ok === false && r.error.code).toBe('KIND_MISMATCH');
  });
});

describe('proposals and diff', () => {
  const proposal = (baseRev: number) => ({
    id: 'prop1', baseRev, actor: 'agent' as const, status: 'pending' as const, summary: 'Trim intro and add B-roll',
    ops: [
      { op: 'ripple_delete', start: 0, end: 60 },
      { op: 'add_gap_fill', trackId: 'V1', id: 'g1', start: 100, duration: 90, prompt: 'broll' },
    ] as Op[],
  });
  it('previews without mutating and reports the diff and runtime change', () => {
    const e = ok(base(), [ins('a', 0, 100), ins('b', 300, 100)]);
    const before = JSON.stringify(e);
    const p = previewProposal(e, proposal(e.rev));
    expect(JSON.stringify(e)).toBe(before);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.diff.added.map((a) => a.id)).toContain('g1');
      expect(p.diff.changed.some((c) => c.id === 'a')).toBe(true);
    }
  });
  it('accept fails with CONFLICT after a human edits a targeted clip; accepting a subset works', () => {
    let e = ok(base(), [ins('a', 0, 100), ins('b', 300, 100)]);
    const baseRev = e.rev;
    e = ok(e, [{ op: 'set_volume', clipId: 'a', volume: 0.8 }]);
    expect(acceptProposal(e, proposal(baseRev)).ok).toBe(false);
    expect(acceptProposal(e, proposal(baseRev), [1]).ok).toBe(true); // only the gap-fill op
  });
  it('diffEdl detects moves between tracks', () => {
    const e = ok(base(), [{ op: 'add_track', id: 'V2', kind: 'video', name: 'V2' }, ins('a', 0, 100)]);
    const e2 = ok(e, [{ op: 'move_clip', clipId: 'a', start: 0, trackId: 'V2' }]);
    expect(diffEdl(e, e2).changed[0]!.fields).toContain('track');
  });
});
