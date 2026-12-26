import type { Asset } from 'coda-edl';

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export class AudioError extends Error { constructor(public code: 'BAD_URL' | 'TOO_LARGE' | 'FETCH_FAILED' | 'NO_AUDIO_TRACK', message: string) { super(message); } }

/** Only public https URLs. Blocks localhost, private and link-local addresses, credentials and non-default ports. */
export function assertPublicHttps(uri: string): URL {
  let u: URL;
  try { u = new URL(uri); } catch { throw new AudioError('BAD_URL', 'asset URL is not a valid URL'); }
  const h = u.hostname.toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  const private4 = v4 && (() => { const [a, b] = [Number(v4[1]), Number(v4[2])]; return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; })();
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) throw new AudioError('BAD_URL', 'only plain https URLs are allowed');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.includes(':') || private4 || !h.includes('.')) throw new AudioError('BAD_URL', 'that address is not allowed');
  return u;
}

async function readLimited(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) throw new AudioError('TOO_LARGE', `file is ${(declared / 1048576).toFixed(0)} MB; the limit is ${max / 1048576} MB`);
  if (!res.body) throw new AudioError('FETCH_FAILED', 'empty response');
  const reader = res.body.getReader(); const chunks: Uint8Array[] = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { void reader.cancel(); throw new AudioError('TOO_LARGE', `file is larger than ${max / 1048576} MB`); }
    chunks.push(value);
  }
  const out = new Uint8Array(n); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

export interface MediaBinding { input(stream: ReadableStream): { transform(): { output(o: Record<string, unknown>): { response(): Promise<Response> } } } }

/** Audio bytes for an asset: audio files directly; video only if the Media Transformations binding can extract the track. */
export async function loadAudio(asset: Asset, env: { MEDIA?: MediaBinding }, fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const url = assertPublicHttps(asset.uri);
  let res: Response;
  try { res = await fetcher(url.toString(), { redirect: 'error', signal: AbortSignal.timeout(20_000) }); }
  catch (e) { throw new AudioError('FETCH_FAILED', `could not download the asset: ${e instanceof Error ? e.message : 'network error'}`); }
  if (!res.ok) throw new AudioError('FETCH_FAILED', `download failed with status ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  if (asset.kind === 'audio' || type.startsWith('audio/')) return readLimited(res, MAX_AUDIO_BYTES);
  if (!env.MEDIA || !res.body) throw new AudioError('NO_AUDIO_TRACK', 'This is a video file. Extracting its audio needs the MEDIA binding (Media Transformations) or the render worker. For now, register the audio track as an audio asset.');
  try {
    const audio = await env.MEDIA.input(res.body).transform().output({ mode: 'audio' }).response();
    return await readLimited(audio, MAX_AUDIO_BYTES);
  } catch (e) {
    if (e instanceof AudioError) throw e;
    throw new AudioError('NO_AUDIO_TRACK', `audio extraction failed: ${e instanceof Error ? e.message : 'unknown error'}`);
  }
}

export function toBase64(bytes: Uint8Array): string {
  let s = ''; const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(s);
}
