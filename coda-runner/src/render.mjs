import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { buildCommand, parseProgress, RenderError } from './graph.mjs';
import { fetchToFile } from './download.mjs';
import { probe } from './probe.mjs';

/** Downloads inputs, probes them, runs FFmpeg, and returns the output file. */
export async function renderPlan(plan, { ffmpeg = 'ffmpeg', workDir, outPath, allowLocal = false, onProgress = () => {}, signal } = {}) {
  if (plan?.version !== 1 || !Array.isArray(plan.video) || !Array.isArray(plan.audio)) throw new RenderError('BAD_PLAN', 'unsupported render plan');
  const uris = [...new Set([...plan.video, ...plan.audio].map((c) => c.uri))];
  const files = new Map();
  let i = 0;
  for (const uri of uris) {
    onProgress(0.05 * (i / Math.max(1, uris.length)), `Downloading input ${i + 1} of ${uris.length}`);
    const p = await fetchToFile(uri, path.join(workDir, 'inputs'), { allowLocal });
    const info = await probe(ffmpeg, p);
    if (info.unreadable) throw new RenderError('UNREADABLE_INPUT', `FFmpeg cannot read ${uri.slice(0, 80)}`);
    files.set(uri, { path: p, hasVideo: info.hasVideo, hasAudio: info.hasAudio });
    i++;
  }
  const { args } = buildCommand(plan, files, outPath);
  await new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let err = '', last = 0;
    p.stdout.on('data', (d) => {
      const f = parseProgress(d, plan.durationSec);
      if (f !== null && f - last >= 0.01) { last = f; onProgress(0.05 + 0.95 * f, 'Encoding'); }
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', (e) => reject(new RenderError('FFMPEG_START', `could not start ffmpeg: ${e.message}`)));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new RenderError('FFMPEG_FAILED', `ffmpeg exited with ${code}: ${err.split('\n').filter(Boolean).slice(-3).join(' | ')}`))));
  });
  const out = await probe(ffmpeg, outPath);
  return { outPath, bytes: statSync(outPath).size, durationSec: out.durationSec, hasAudio: out.hasAudio };
}
