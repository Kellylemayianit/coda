import { findPauses, type Analysis, type Span } from 'coda-edl';

export interface Normalized { text: string; spans: Span[]; durationSec?: number; wordCount: number; granularity: 'words' | 'segments' }

/**
 * Whisper on Workers AI has returned two shapes over time: the older model gives top-level `words`,
 * the large-v3-turbo model documents `segments` (with optional `words`). Accept all of them.
 * Word timing gives the best dead-air detection; segment timing still finds long pauses.
 */
export function normalizeWhisper(res: unknown): Normalized {
  const r = ((res as any)?.result ?? res ?? {}) as any;
  const words: Span[] = [];
  const pushWords = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const w of list as any[]) {
      const start = Number(w?.start), end = Number(w?.end), text = String(w?.word ?? w?.text ?? '').trim();
      if (Number.isFinite(start) && Number.isFinite(end)) words.push({ start, end, text });
    }
  };
  pushWords(r.words);
  const hadTopLevelWords = words.length > 0;
  const segs: Span[] = [];
  for (const s of Array.isArray(r.segments) ? (r.segments as any[]) : []) {
    if (!hadTopLevelWords) pushWords(s?.words);
    const start = Number(s?.start), end = Number(s?.end);
    if (Number.isFinite(start) && Number.isFinite(end)) segs.push({ start, end, text: String(s?.text ?? '').trim() });
  }
  const spans = words.length ? words : segs;
  const last = spans.reduce((m, s) => Math.max(m, s.end), 0);
  const dur = Number(r.transcription_info?.duration ?? r.duration);
  const text = typeof r.text === 'string' ? r.text.trim() : spans.map((s) => s.text).join(' ');
  return { text, spans, durationSec: Number.isFinite(dur) && dur > 0 ? dur : last || undefined, wordCount: Number(r.word_count) || words.length || text.split(/\s+/).filter(Boolean).length, granularity: words.length ? 'words' : 'segments' };
}

export function toAnalysis(assetId: string, n: Normalized, minGap: number): Analysis & { granularity: Normalized['granularity']; minGap: number } {
  return { assetId, status: 'ready', durationSec: n.durationSec, wordCount: n.wordCount, text: n.text, pauses: findPauses(n.spans, { minGap, durationSec: n.durationSec }), granularity: n.granularity, minGap };
}
