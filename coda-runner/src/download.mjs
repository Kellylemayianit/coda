import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { RenderError } from './graph.mjs';

const MAX_BYTES = 8 * 1024 ** 3;

/** Only public https URLs, unless `allowLocal` (tests and trusted local files). Same rules as the Worker uses for analysis. */
export function assertDownloadable(uri, { allowLocal = false } = {}) {
  if (allowLocal) {
    if (path.isAbsolute(uri)) return { kind: 'local', path: uri };
    if (uri.startsWith('file://')) return { kind: 'local', path: new URL(uri).pathname };
    if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(uri)) return { kind: 'remote', url: new URL(uri) };
  }
  let u;
  try { u = new URL(uri); } catch { throw new RenderError('BAD_URL', `not a valid URL: ${uri.slice(0, 80)}`); }
  const h = u.hostname.toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  const priv = v4 && (() => { const a = +v4[1], b = +v4[2]; return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; })();
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) throw new RenderError('BAD_URL', 'only plain https URLs are allowed');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.includes(':') || priv || !h.includes('.')) throw new RenderError('BAD_URL', `address not allowed: ${h}`);
  return { kind: 'remote', url: u };
}

/** Returns a local file path for the asset, downloading it when needed (redirects are followed hop by hop and re-checked). */
export async function fetchToFile(uri, dir, { allowLocal = false, fetchImpl = fetch, timeoutMs = 30 * 60_000 } = {}) {
  const target = assertDownloadable(uri, { allowLocal });
  if (target.kind === 'local') {
    if (!existsSync(target.path)) throw new RenderError('MISSING_INPUT', `file not found: ${target.path}`);
    return target.path;
  }
  mkdirSync(dir, { recursive: true });
  const ext = path.extname(target.url.pathname).slice(0, 8).replace(/[^.\w]/g, '') || '.bin';
  const dest = path.join(dir, createHash('sha256').update(uri).digest('hex').slice(0, 24) + ext);
  if (existsSync(dest)) return dest;
  let url = target.url, res;
  for (let hop = 0; hop < 4; hop++) {
    res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = assertDownloadable(new URL(res.headers.get('location'), url).toString(), { allowLocal }).url;
      continue;
    }
    break;
  }
  if (!res.ok || !res.body) throw new RenderError('DOWNLOAD_FAILED', `download failed (${res.status}) for ${url.hostname}`);
  if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new RenderError('TOO_LARGE', 'input file is larger than the 8 GB limit');
  let seen = 0;
  const limited = Readable.fromWeb(res.body).on('data', (c) => { seen += c.length; if (seen > MAX_BYTES) limited.destroy(new RenderError('TOO_LARGE', 'input file is larger than the 8 GB limit')); });
  await pipeline(limited, createWriteStream(dest));
  return dest;
}
