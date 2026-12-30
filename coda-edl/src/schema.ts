import { z } from 'zod';

/** Stable ids: letters, digits, "-" and "_". Agents target these, never timestamps. */
export const Id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'ids use letters, digits, - and _');
/** All times are integer frames. Seconds never appear in the EDL, so there is no rounding drift. */
export const Frame = z.number().int().nonnegative();
export const Duration = z.number().int().positive();
export const Fps = z.object({ num: z.number().int().positive(), den: z.number().int().positive() });

export const Asset = z.object({
  id: Id,
  kind: z.enum(['video', 'audio', 'image']),
  uri: z.string().min(1),
  name: z.string().optional(),
  /** Required for video/audio in practice; images have no natural length. */
  durationFrames: Duration.optional(),
  source: z.enum(['upload', 'stock', 'generated']).default('upload'),
});

/** A declarative, idempotent request for a generated clip. Same prompt+model => same promptHash => cacheable. */
export const GapFillNode = z.object({
  prompt: z.string().min(1).max(2000),
  model: z.string().max(100).optional(),
  status: z.enum(['pending', 'generating', 'ready', 'failed']),
  promptHash: z.string(),
  resolvedAssetId: Id.optional(),
  error: z.string().max(500).optional(),
});

const clipBase = {
  id: Id,
  start: Frame,
  duration: Duration,
  /** Revision at which this clip last changed. Used to reject stale agent ops (human wins). */
  modRev: z.number().int().nonnegative(),
};
export const MediaClip = z.object({
  type: z.literal('media'), ...clipBase,
  assetId: Id, srcIn: Frame, volume: z.number().min(0).max(4),
});
export const GapFillClip = z.object({ type: z.literal('gap_fill'), ...clipBase, node: GapFillNode });
export const Clip = z.discriminatedUnion('type', [MediaClip, GapFillClip]);

export const Track = z.object({
  id: Id, kind: z.enum(['video', 'audio']), name: z.string().max(80), clips: z.array(Clip),
});
export const Marker = z.object({ id: Id, frame: Frame, label: z.string().max(200) });

export const EDL = z.object({
  version: z.literal(1),
  id: Id,
  fps: Fps,
  /** Increments by exactly 1 per applied batch of ops. */
  rev: z.number().int().nonnegative(),
  tracks: z.array(Track),
  assets: z.record(Id, Asset),
  markers: z.array(Marker),
});

// ---------- Operations (the only way to change an EDL) ----------
const opId = { id: Id.optional() };

export const InsertClip = z.object({
  op: z.literal('insert_clip'), trackId: Id,
  clip: z.object({ ...opId, assetId: Id, start: Frame, duration: Duration, srcIn: Frame.default(0), volume: z.number().min(0).max(4).optional() }),
});
export const TrimClip = z.object({
  op: z.literal('trim_clip'), clipId: Id, edge: z.enum(['start', 'end']),
  /** Timeline frame the chosen edge moves to. */
  frame: Frame,
});
export const SplitClip = z.object({ op: z.literal('split_clip'), clipId: Id, at: Frame, newClipId: Id.optional() });
export const MoveClip = z.object({ op: z.literal('move_clip'), clipId: Id, start: Frame, trackId: Id.optional() });
export const DeleteClip = z.object({ op: z.literal('delete_clip'), clipId: Id, ripple: z.boolean().default(false) });
/** Remove [start,end) from the timeline and close the gap. Default: all tracks, which keeps sync. */
export const RippleDelete = z.object({
  op: z.literal('ripple_delete'), start: Frame, end: Frame, trackIds: z.array(Id).optional(),
});
export const SetVolume = z.object({ op: z.literal('set_volume'), clipId: Id, volume: z.number().min(0).max(4) });
export const AddTrack = z.object({ op: z.literal('add_track'), ...opId, kind: z.enum(['video', 'audio']), name: z.string().max(80) });
export const AddAsset = z.object({ op: z.literal('add_asset'), asset: Asset });
export const AddMarker = z.object({ op: z.literal('add_marker'), ...opId, frame: Frame, label: z.string().max(200) });
export const AddGapFill = z.object({
  op: z.literal('add_gap_fill'), trackId: Id, ...opId, start: Frame, duration: Duration,
  prompt: z.string().min(1).max(2000), model: z.string().max(100).optional(),
});
export const SetGapFillPrompt = z.object({
  op: z.literal('set_gap_fill_prompt'), clipId: Id, prompt: z.string().min(1).max(2000), model: z.string().max(100).optional(),
});
export const SetGapFillStatus = z.object({
  op: z.literal('set_gap_fill_status'), clipId: Id, status: z.enum(['generating', 'failed']), error: z.string().max(500).optional(),
});
export const ResolveGapFill = z.object({ op: z.literal('resolve_gap_fill'), clipId: Id, assetId: Id });

export const Op = z.discriminatedUnion('op', [
  InsertClip, TrimClip, SplitClip, MoveClip, DeleteClip, RippleDelete, SetVolume,
  AddTrack, AddMarker, AddAsset, AddGapFill, SetGapFillPrompt, SetGapFillStatus, ResolveGapFill,
]);

export const Proposal = z.object({
  id: Id,
  /** The revision the agent read before planning. */
  baseRev: z.number().int().nonnegative(),
  actor: z.literal('agent').default('agent'),
  summary: z.string().max(500).optional(),
  ops: z.array(Op).min(1).max(200),
  status: z.enum(['pending', 'accepted', 'rejected']).default('pending'),
});

export const Mode = z.enum(['manual', 'copilot', 'autopilot']);
export type Mode = z.infer<typeof Mode>;
export type EDL = z.infer<typeof EDL>;
export type Asset = z.infer<typeof Asset>;
export type Track = z.infer<typeof Track>;
export type Clip = z.infer<typeof Clip>;
export type MediaClip = z.infer<typeof MediaClip>;
export type GapFillClip = z.infer<typeof GapFillClip>;
export type Op = z.infer<typeof Op>;
export type Proposal = z.infer<typeof Proposal>;
