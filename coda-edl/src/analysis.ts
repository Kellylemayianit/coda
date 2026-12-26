import type { EDL, MediaClip, Op } from './schema';

/** A stretch of speech in source media, in seconds from the start of the source file. */
export interface Span { start: number; end: number; text: string }
export interface Pause { start: number; end: number }
export interface CutSuggestion { clipId: string; start: number; end: number; seconds: number }

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Dead air = gaps between spans of speech (words, or whole segments when word timing is unavailable).
 * Leading silence counts; trailing silence counts only when the media duration is known.
 * With no speech at all (music, B-roll) nothing is reported: absence of words is not dead air.
 */
export function findPauses(spans: Span[], opts: { minGap?: number; durationSec?: number } = {}): Pause[] {
  const minGap = opts.minGap ?? 0.8;
  const sorted = spans.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start).sort((a, b) => a.start - b.start);
  if (!sorted.length) return [];
  const out: Pause[] = [];
  let prevEnd = 0;
  for (const s of sorted) {
    if (s.start - prevEnd >= minGap) out.push({ start: r3(prevEnd), end: r3(s.start) });
    prevEnd = Math.max(prevEnd, s.end);
  }
  if (opts.durationSec !== undefined && opts.durationSec - prevEnd >= minGap) out.push({ start: r3(prevEnd), end: r3(opts.durationSec) });
  return out;
}

/**
 * Turn source-time pauses into timeline ranges for one media clip.
 * `keep` seconds of silence are left on each side so cuts do not sound abrupt.
 */
export function cutsForClip(edl: EDL, clip: MediaClip, pauses: Pause[], opts: { keep?: number; minCut?: number } = {}): CutSuggestion[] {
  const keep = opts.keep ?? 0.25, minCut = opts.minCut ?? 0.3;
  const fps = edl.fps.num / edl.fps.den;
  const winStart = clip.srcIn / fps, winEnd = (clip.srcIn + clip.duration) / fps;
  const out: CutSuggestion[] = [];
  for (const p of pauses) {
    const s = Math.max(p.start + keep, winStart), e = Math.min(p.end - keep, winEnd);
    if (e - s < minCut) continue;
    const start = clip.start + Math.round((s - winStart) * fps);
    const end = clip.start + Math.round((e - winStart) * fps);
    if (end > start) out.push({ clipId: clip.id, start, end, seconds: r3((end - start) / fps) });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Cuts as ops. Applied last-to-first so earlier ranges are not shifted by later deletions. */
export function cutOps(cuts: { start: number; end: number }[]): Op[] {
  return [...cuts].sort((a, b) => b.start - a.start).map((c) => ({ op: 'ripple_delete' as const, start: c.start, end: c.end }));
}

export interface Analysis {
  assetId: string;
  status: 'ready' | 'failed';
  durationSec?: number;
  wordCount?: number;
  text?: string;
  pauses: Pause[];
  error?: string;
}

/** Every media clip's suggested cuts, given analyses by asset id. */
export function allCuts(edl: EDL, analyses: Record<string, Analysis | undefined>, opts?: { keep?: number; minCut?: number }): CutSuggestion[] {
  const out: CutSuggestion[] = [];
  for (const t of edl.tracks) for (const c of t.clips) {
    if (c.type !== 'media') continue;
    const a = analyses[c.assetId];
    if (a?.status === 'ready') out.push(...cutsForClip(edl, c, a.pauses, opts));
  }
  return out.sort((a, b) => a.start - b.start);
}
