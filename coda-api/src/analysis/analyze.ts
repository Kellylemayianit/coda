import type { Asset } from 'coda-edl';
import type { AiBinding } from '../llm/workersai';
import { loadAudio, toBase64, type MediaBinding } from './audio';
import { normalizeWhisper, toAnalysis, type Normalized } from './whisper';

export const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';

export async function analyzeAsset(env: { AI: AiBinding; MEDIA?: MediaBinding }, asset: Asset, opts: { minGap?: number; language?: string } = {}, fetcher: typeof fetch = fetch) {
  const bytes = await loadAudio(asset, env, fetcher);
  const input: Record<string, unknown> = { audio: toBase64(bytes) };
  if (opts.language) input.language = opts.language;
  const raw = await env.AI.run(WHISPER_MODEL, input);
  const n: Normalized = normalizeWhisper(raw);
  return { normalized: n, analysis: toAnalysis(asset.id, n, opts.minGap ?? 0.8) };
}
