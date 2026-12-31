import type { EDL, Clip } from './schema';
import { promptHash } from './engine';

export type Quality = 'preview' | 'master';
export interface PlanClip {
  id: string; assetId: string; kind: 'video' | 'image' | 'audio'; uri: string;
  /** All times are seconds. `start` is on the timeline, `srcIn` is the offset into the source file. */
  start: number; duration: number; srcIn: number; volume: number;
  /** Stacking order among video clips: higher is drawn on top. */
  layer: number; fromGapFill?: boolean;
}
export interface RenderPlan {
  version: 1; projectId: string; rev: number; quality: Quality;
  fps: { num: number; den: number }; width: number; height: number; durationSec: number;
  video: PlanClip[]; audio: PlanClip[];
}
export interface PlanProblem { severity: 'error' | 'warning'; code: 'EMPTY' | 'ASSET_MISSING' | 'BAD_URI' | 'GAP_NOT_READY'; clipId?: string; message: string }
export interface CompiledPlan { plan: RenderPlan; problems: PlanProblem[]; ok: boolean; hash: string }

export const SIZES: Record<Quality, { width: number; height: number }> = { preview: { width: 854, height: 480 }, master: { width: 1920, height: 1080 } };
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * Flattens the timeline into something a renderer can execute without knowing about tracks, ops or revisions.
 * A preview tolerates unfinished gap-fills (they render as black); a master refuses them.
 */
export function compilePlan(edl: EDL, opts: { quality: Quality; width?: number; height?: number }): CompiledPlan {
  const fps = edl.fps.num / edl.fps.den;
  const problems: PlanProblem[] = [];
  const video: PlanClip[] = []; const audio: PlanClip[] = [];
  const size = { ...SIZES[opts.quality], ...(opts.width && opts.height ? { width: opts.width, height: opts.height } : {}) };
  let layer = -1; let end = 0;

  for (const track of edl.tracks) {
    if (track.kind === 'video') layer++;
    for (const c of track.clips) {
      const resolved = resolve(edl, c);
      if ('problem' in resolved) {
        const sev = resolved.problem.code === 'GAP_NOT_READY' && opts.quality === 'preview' ? 'warning' : 'error';
        problems.push({ ...resolved.problem, severity: sev, clipId: c.id });
        continue;
      }
      const { asset, srcIn, fromGapFill } = resolved;
      if (!/^https?:\/\//i.test(asset.uri)) { problems.push({ severity: 'error', code: 'BAD_URI', clipId: c.id, message: `asset ${asset.id} has no http(s) URL the renderer can download` }); continue; }
      const pc: PlanClip = {
        id: c.id, assetId: asset.id, kind: track.kind === 'audio' ? 'audio' : asset.kind === 'image' ? 'image' : 'video', uri: asset.uri,
        start: r6(c.start / fps), duration: r6(c.duration / fps), srcIn: r6(srcIn / fps),
        volume: c.type === 'media' ? c.volume : 1, layer: track.kind === 'video' ? layer : 0, ...(fromGapFill ? { fromGapFill: true } : {}),
      };
      (track.kind === 'audio' ? audio : video).push(pc);
      end = Math.max(end, c.start + c.duration);
    }
  }
  const sortFn = (a: PlanClip, b: PlanClip) => a.layer - b.layer || a.start - b.start;
  video.sort(sortFn); audio.sort((a, b) => a.start - b.start);
  if (!video.length && !audio.length) problems.push({ severity: 'error', code: 'EMPTY', message: 'There is nothing to render yet.' });

  const plan: RenderPlan = { version: 1, projectId: edl.id, rev: edl.rev, quality: opts.quality, fps: edl.fps, ...size, durationSec: r6(end / fps), video, audio };
  const { rev: _rev, ...content } = plan; // the same content renders the same file, whatever revision it came from
  return { plan, problems, ok: !problems.some((p) => p.severity === 'error'), hash: promptHash(JSON.stringify(content), 'render') };
}

function resolve(edl: EDL, c: Clip):
  | { asset: EDL['assets'][string]; srcIn: number; fromGapFill: boolean }
  | { problem: Omit<PlanProblem, 'severity' | 'clipId'> } {
  if (c.type === 'media') {
    const asset = edl.assets[c.assetId];
    return asset ? { asset, srcIn: c.srcIn, fromGapFill: false } : { problem: { code: 'ASSET_MISSING', message: `asset ${c.assetId} is not in the project` } };
  }
  const id = c.node.resolvedAssetId;
  if (c.node.status !== 'ready' || !id) return { problem: { code: 'GAP_NOT_READY', message: `generated clip ${c.id} is ${c.node.status}, not ready` } };
  const asset = edl.assets[id];
  return asset ? { asset, srcIn: 0, fromGapFill: true } : { problem: { code: 'ASSET_MISSING', message: `asset ${id} is not in the project` } };
}
