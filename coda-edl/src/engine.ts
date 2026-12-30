import { z } from 'zod';
import { EDL, Op, type Clip, type MediaClip, type Track, type Asset } from './schema';

export type Actor = 'human' | 'agent';
export interface ApplyContext {
  actor: Actor;
  /** Revision the caller last read. For agents, ops touching clips changed after this are rejected (human wins). */
  baseRev?: number;
  /** Id generator. Default is deterministic: <prefix>_r<newRev>_<n>. */
  genId?: (prefix: string) => string;
}
export type OpErrorCode =
  | 'INVALID_OP' | 'TRACK_NOT_FOUND' | 'CLIP_NOT_FOUND' | 'ASSET_NOT_FOUND' | 'OVERLAP'
  | 'OUT_OF_RANGE' | 'KIND_MISMATCH' | 'CONFLICT' | 'DUPLICATE_ID' | 'NOT_GAP_FILL' | 'NOT_MEDIA';
export interface Changes { created: string[]; modified: string[]; deleted: string[] }
export type ApplyResult =
  | { ok: true; edl: EDL; rev: number; changes: Changes }
  /** On failure nothing is applied. The caller attaches the current EDL so the agent can retry. */
  | { ok: false; error: { code: OpErrorCode; message: string; opIndex: number; currentRev: number } };

class Fail extends Error {
  constructor(public code: OpErrorCode, message: string) { super(message); }
}

export function createEmptyEdl(opts: { id: string; fps?: { num: number; den: number }; withDefaultTracks?: boolean }): EDL {
  const tracks: Track[] = opts.withDefaultTracks === false ? [] : [
    { id: 'V1', kind: 'video', name: 'V1', clips: [] },
    { id: 'A1', kind: 'audio', name: 'A1', clips: [] },
  ];
  return { version: 1, id: opts.id, fps: opts.fps ?? { num: 30, den: 1 }, rev: 0, tracks, assets: {}, markers: [] };
}

/** Non-cryptographic 53-bit hash (cyrb53). Fine as a cache key inside the EDL; use SHA-256 server-side if you need more. */
export function promptHash(prompt: string, model?: string): string {
  const s = `${model ?? ''}\u0000${prompt.trim()}`;
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507); h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507); h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

interface State {
  edl: EDL; ctx: ApplyContext; newRev: number; genId: (p: string) => string;
  touched: Set<string>; created: Set<string>; deleted: Set<string>; dirty: Set<string>;
}

const endOf = (c: Clip) => c.start + c.duration;

function findTrack(e: EDL, id: string): Track {
  const t = e.tracks.find((x) => x.id === id);
  if (!t) throw new Fail('TRACK_NOT_FOUND', `track ${id} does not exist`);
  return t;
}
function findClip(e: EDL, id: string): { track: Track; clip: Clip } | undefined {
  for (const track of e.tracks) {
    const clip = track.clips.find((c) => c.id === id);
    if (clip) return { track, clip };
  }
  return undefined;
}
function needClip(e: EDL, id: string) {
  const r = findClip(e, id);
  if (!r) throw new Fail('CLIP_NOT_FOUND', `clip ${id} does not exist (it may have been deleted); re-read the timeline`);
  return r;
}
function needMedia(c: Clip): MediaClip {
  if (c.type !== 'media') throw new Fail('NOT_MEDIA', `clip ${c.id} is a gap-fill, not a media clip`);
  return c;
}
function needAsset(e: EDL, id: string): Asset {
  const a = e.assets[id];
  if (!a) throw new Fail('ASSET_NOT_FOUND', `asset ${id} is not in the project`);
  return a;
}
function kindOk(track: Track, asset: Asset) {
  return track.kind === 'audio' ? asset.kind === 'audio' : asset.kind === 'video' || asset.kind === 'image';
}

/** Reject an agent op that touches a clip a human changed after the agent's base revision. */
function guard(s: State, c: Clip) {
  const { actor, baseRev } = s.ctx;
  if (actor !== 'agent' || baseRev === undefined) return;
  if (s.touched.has(c.id) || s.created.has(c.id)) return;
  if (c.modRev > baseRev) {
    throw new Fail('CONFLICT', `clip ${c.id} changed at rev ${c.modRev}, after your base rev ${baseRev}; re-read and retry`);
  }
}
function touch(s: State, c: Clip, trackId: string) {
  guard(s, c);
  s.touched.add(c.id);
  c.modRev = s.newRev;
  s.dirty.add(trackId);
}
function register(s: State, c: Clip, trackId: string) {
  if (findClip(s.edl, c.id)) throw new Fail('DUPLICATE_ID', `id ${c.id} is already used`);
  s.created.add(c.id);
  c.modRev = s.newRev;
  s.dirty.add(trackId);
}

function validateTrack(e: EDL, t: Track) {
  t.clips.sort((a, b) => a.start - b.start);
  let prevEnd = 0; let prevId = '';
  for (const c of t.clips) {
    if (c.start < prevEnd) throw new Fail('OVERLAP', `clip ${c.id} overlaps ${prevId} on track ${t.id}`);
    prevEnd = endOf(c); prevId = c.id;
    if (c.type === 'media') {
      const a = needAsset(e, c.assetId);
      if (!kindOk(t, a)) throw new Fail('KIND_MISMATCH', `a ${a.kind} asset cannot sit on ${t.kind} track ${t.id}`);
      if (a.durationFrames !== undefined && c.srcIn + c.duration > a.durationFrames) {
        throw new Fail('OUT_OF_RANGE', `clip ${c.id} reads past the end of asset ${a.id} (${c.srcIn + c.duration} > ${a.durationFrames} frames)`);
      }
    } else if (t.kind !== 'video') {
      throw new Fail('KIND_MISMATCH', `gap-fill clips live on video tracks, not ${t.id}`);
    }
  }
}

function run(s: State, op: Op) {
  const e = s.edl;
  switch (op.op) {
    case 'insert_clip': {
      const t = findTrack(e, op.trackId);
      const a = needAsset(e, op.clip.assetId);
      if (!kindOk(t, a)) throw new Fail('KIND_MISMATCH', `a ${a.kind} asset cannot sit on ${t.kind} track ${t.id}`);
      const clip: MediaClip = {
        type: 'media', id: op.clip.id ?? s.genId('clip'), assetId: a.id,
        start: op.clip.start, duration: op.clip.duration, srcIn: op.clip.srcIn, volume: op.clip.volume ?? 1, modRev: s.newRev,
      };
      register(s, clip, t.id);
      t.clips.push(clip);
      return;
    }
    case 'trim_clip': {
      const { track, clip } = needClip(e, op.clipId);
      touch(s, clip, track.id);
      const end = endOf(clip);
      if (op.edge === 'start') {
        if (op.frame >= end) throw new Fail('OUT_OF_RANGE', `new start ${op.frame} must be before the clip end ${end}`);
        const delta = op.frame - clip.start;
        if (clip.type === 'media') {
          if (clip.srcIn + delta < 0) throw new Fail('OUT_OF_RANGE', 'cannot extend past the start of the source');
          clip.srcIn += delta;
        }
        clip.start = op.frame; clip.duration = end - op.frame;
      } else {
        if (op.frame <= clip.start) throw new Fail('OUT_OF_RANGE', `new end ${op.frame} must be after the clip start ${clip.start}`);
        clip.duration = op.frame - clip.start; // source range is checked in validateTrack
      }
      return;
    }
    case 'split_clip': {
      const { track, clip } = needClip(e, op.clipId);
      if (clip.type !== 'media') throw new Fail('INVALID_OP', 'gap-fill clips cannot be split');
      if (op.at <= clip.start || op.at >= endOf(clip)) throw new Fail('OUT_OF_RANGE', `split point ${op.at} must be inside the clip (${clip.start}-${endOf(clip)})`);
      touch(s, clip, track.id);
      const right: MediaClip = { ...clip, id: op.newClipId ?? s.genId('clip'), start: op.at, srcIn: clip.srcIn + (op.at - clip.start), duration: endOf(clip) - op.at };
      clip.duration = op.at - clip.start;
      register(s, right, track.id);
      track.clips.push(right);
      return;
    }
    case 'move_clip': {
      const { track, clip } = needClip(e, op.clipId);
      touch(s, clip, track.id);
      const dest = op.trackId ? findTrack(e, op.trackId) : track;
      if (dest !== track) {
        track.clips = track.clips.filter((c) => c.id !== clip.id);
        dest.clips.push(clip); s.dirty.add(dest.id);
      }
      clip.start = op.start;
      return;
    }
    case 'delete_clip': {
      const { track, clip } = needClip(e, op.clipId);
      guard(s, clip);
      const gapStart = clip.start, len = clip.duration;
      track.clips = track.clips.filter((c) => c.id !== clip.id);
      s.deleted.add(clip.id); s.dirty.add(track.id);
      if (op.ripple) {
        for (const c of track.clips) if (c.start >= gapStart) { touch(s, c, track.id); c.start -= len; }
      }
      return;
    }
    case 'ripple_delete': {
      if (op.end <= op.start) throw new Fail('INVALID_OP', 'ripple_delete needs end > start');
      const len = op.end - op.start;
      const targets = op.trackIds ? op.trackIds.map((id) => findTrack(e, id)) : e.tracks;
      for (const t of targets) {
        const out: Clip[] = [];
        for (const c of t.clips) {
          const cs = c.start, ce = endOf(c);
          if (ce <= op.start) { out.push(c); continue; }
          touch(s, c, t.id);
          if (cs >= op.end) { c.start -= len; out.push(c); continue; }
          if (cs >= op.start && ce <= op.end) { s.deleted.add(c.id); continue; }
          if (cs < op.start && ce <= op.end) { c.duration = op.start - cs; out.push(c); continue; }
          if (cs >= op.start) { // starts inside the cut, ends after it
            if (c.type === 'media') c.srcIn += op.end - cs;
            c.start = op.start; c.duration = ce - op.end; out.push(c); continue;
          }
          // the cut is strictly inside this clip
          if (c.type === 'gap_fill') { c.duration -= len; out.push(c); continue; }
          const right: MediaClip = { ...c, id: s.genId('clip'), start: op.start, srcIn: c.srcIn + (op.end - cs), duration: ce - op.end };
          register(s, right, t.id);
          c.duration = op.start - cs;
          out.push(c, right);
        }
        t.clips = out; s.dirty.add(t.id);
      }
      return;
    }
    case 'set_volume': {
      const { track, clip } = needClip(e, op.clipId);
      const m = needMedia(clip);
      touch(s, m, track.id); m.volume = op.volume;
      return;
    }
    case 'add_track': {
      const id = op.id ?? s.genId('track');
      if (e.tracks.some((t) => t.id === id)) throw new Fail('DUPLICATE_ID', `track ${id} already exists`);
      e.tracks.push({ id, kind: op.kind, name: op.name, clips: [] });
      return;
    }
    case 'add_asset': {
      if (e.assets[op.asset.id]) throw new Fail('DUPLICATE_ID', `asset ${op.asset.id} already exists`);
      e.assets[op.asset.id] = op.asset;
      return;
    }
    case 'add_marker': {
      const id = op.id ?? s.genId('marker');
      if (e.markers.some((m) => m.id === id)) throw new Fail('DUPLICATE_ID', `marker ${id} already exists`);
      e.markers.push({ id, frame: op.frame, label: op.label });
      return;
    }
    case 'add_gap_fill': {
      const t = findTrack(e, op.trackId);
      const clip: Clip = {
        type: 'gap_fill', id: op.id ?? s.genId('gap'), start: op.start, duration: op.duration, modRev: s.newRev,
        node: { prompt: op.prompt, model: op.model, status: 'pending', promptHash: promptHash(op.prompt, op.model) },
      };
      register(s, clip, t.id);
      t.clips.push(clip);
      return;
    }
    case 'set_gap_fill_prompt': {
      const { track, clip } = needClip(e, op.clipId);
      if (clip.type !== 'gap_fill') throw new Fail('NOT_GAP_FILL', `clip ${clip.id} is not a gap-fill`);
      touch(s, clip, track.id);
      clip.node = { prompt: op.prompt, model: op.model, status: 'pending', promptHash: promptHash(op.prompt, op.model) };
      return;
    }
    case 'set_gap_fill_status': {
      const { track, clip } = needClip(e, op.clipId);
      if (clip.type !== 'gap_fill') throw new Fail('NOT_GAP_FILL', `clip ${clip.id} is not a gap-fill`);
      touch(s, clip, track.id);
      clip.node.status = op.status; clip.node.error = op.status === 'failed' ? op.error : undefined;
      return;
    }
    case 'resolve_gap_fill': {
      const { track, clip } = needClip(e, op.clipId);
      if (clip.type !== 'gap_fill') throw new Fail('NOT_GAP_FILL', `clip ${clip.id} is not a gap-fill`);
      const a = needAsset(e, op.assetId);
      if (!kindOk(track, a)) throw new Fail('KIND_MISMATCH', `a ${a.kind} asset cannot fill a gap on ${track.kind} track ${track.id}`);
      touch(s, clip, track.id);
      clip.node.status = 'ready'; clip.node.resolvedAssetId = a.id; clip.node.error = undefined;
      return;
    }
  }
}

/**
 * Apply a batch of ops atomically. Input ops are validated here, so raw LLM output can be passed straight in.
 * One successful batch = exactly one new revision. Any failure leaves the input EDL untouched.
 */
/** Format up to `max` Zod validation issues into one concise message. */
export function formatZodIssues(issues: readonly { path: PropertyKey[]; message: string }[], fallback = 'input', max = 3): string {
  return issues.slice(0, max).map((i) => `${i.path.join('.') || fallback}: ${i.message}`).join('; ');
}

export function applyOps(edl: EDL, rawOps: unknown[], ctx: ApplyContext): ApplyResult {
  const parsed = z.array(Op).min(1).max(200).safeParse(rawOps);
  if (!parsed.success) {
    return { ok: false, error: { code: 'INVALID_OP', message: formatZodIssues(parsed.error.issues, 'ops'), opIndex: -1, currentRev: edl.rev } };
  }
  const work = structuredClone(edl);
  const newRev = edl.rev + 1;
  let n = 0;
  const s: State = {
    edl: work, ctx, newRev,
    genId: ctx.genId ?? ((p) => `${p}_r${newRev}_${++n}`),
    touched: new Set(), created: new Set(), deleted: new Set(), dirty: new Set(),
  };
  for (let i = 0; i < parsed.data.length; i++) {
    try {
      run(s, parsed.data[i]!);
      for (const id of s.dirty) validateTrack(work, findTrack(work, id));
      s.dirty.clear();
    } catch (err) {
      if (err instanceof Fail) return { ok: false, error: { code: err.code, message: err.message, opIndex: i, currentRev: edl.rev } };
      throw err;
    }
  }
  work.rev = newRev;
  const created = [...s.created].filter((id) => !s.deleted.has(id));
  const deleted = [...s.deleted];
  const modified = [...s.touched].filter((id) => !s.created.has(id) && !s.deleted.has(id));
  return { ok: true, edl: work, rev: newRev, changes: { created, modified, deleted } };
}

export const timelineEnd = (e: EDL) => Math.max(0, ...e.tracks.flatMap((t) => t.clips.map(endOf)));
