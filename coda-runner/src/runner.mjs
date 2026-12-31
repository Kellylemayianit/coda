import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderPlan } from './render.mjs';
import { deliver } from './sink.mjs';

/** Talks to Coda's runner endpoints. The token is a separate secret from the user API key and can only touch these routes. */
export class CodaClient {
  constructor(baseUrl, token, fetchImpl = fetch) { this.base = baseUrl.replace(/\/$/, ''); this.token = token; this.f = fetchImpl; }
  async call(project, sub, body) {
    const res = await this.f(`${this.base}/api/projects/${encodeURIComponent(project)}/runner/${sub}`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
    });
    if (res.status === 204) return null;
    const json = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(json?.error ?? `HTTP ${res.status}`), { status: res.status });
    return json;
  }
  claim(project, runnerId, leaseSec) { return this.call(project, 'claim', { runnerId, leaseSec }); }
  progress(project, jobId, runnerId, pct, message) { return this.call(project, `jobs/${jobId}/progress`, { runnerId, pct, message }); }
  complete(project, jobId, runnerId, output) { return this.call(project, `jobs/${jobId}/complete`, { runnerId, output }); }
  fail(project, jobId, runnerId, error, retryable) { return this.call(project, `jobs/${jobId}/fail`, { runnerId, error, retryable }); }
}

/** Claims at most one job for the project, renders it, delivers the file, and reports back. Returns what happened. */
export async function runOnce(client, project, cfg, log = console.log) {
  const claimed = await client.claim(project, cfg.runnerId, cfg.leaseSec ?? 90);
  if (!claimed) return { idle: true };
  const { job, plan } = claimed;
  log(`[${project}] claimed ${job.id} (${job.kind}, attempt ${job.attempts})`);
  const work = mkdtempSync(path.join(cfg.tmpDir ?? tmpdir(), 'coda-render-'));
  let lastSent = 0;
  const beat = (pct, msg) => {
    const now = Date.now();
    if (now - lastSent < 3000 && pct < 1) return;
    lastSent = now;
    client.progress(project, job.id, cfg.runnerId, Math.round(pct * 100) / 100, msg).catch(() => {});
  };
  try {
    const out = path.join(work, `${job.id}.mp4`);
    const r = await renderPlan(plan, { ffmpeg: cfg.ffmpeg, workDir: work, outPath: out, allowLocal: cfg.allowLocal, onProgress: beat });
    await client.progress(project, job.id, cfg.runnerId, 0.99, 'Delivering');
    const uri = await deliver({ file: out, projectId: project, jobId: job.id, kind: job.kind }, { outDir: cfg.outDir, command: cfg.outputCommand });
    await client.complete(project, job.id, cfg.runnerId, { uri, bytes: r.bytes, durationSec: r.durationSec, hasAudio: r.hasAudio });
    log(`[${project}] ${job.id} done: ${uri}`);
    return { done: job.id, uri };
  } catch (e) {
    const retryable = !['BAD_PLAN', 'BAD_URL', 'NO_VIDEO_STREAM', 'NO_AUDIO_STREAM', 'UNREADABLE_INPUT', 'FFMPEG_FAILED', 'TOO_LARGE'].includes(e.code);
    log(`[${project}] ${job.id} failed: ${e.message}`);
    await client.fail(project, job.id, cfg.runnerId, String(e.message).slice(0, 500), retryable).catch(() => {});
    return { failed: job.id, error: e.message };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function loop(client, cfg, log = console.log, signal) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  log(`Coda runner ${cfg.runnerId} watching: ${cfg.projects.join(', ')}`);
  while (!signal?.aborted) {
    let worked = false;
    for (const p of cfg.projects) {
      try { const r = await runOnce(client, p, cfg, log); if (!r.idle) worked = true; }
      catch (e) { log(`[${p}] ${e.message}`); }
    }
    if (!worked) await sleep((cfg.pollSeconds ?? 5) * 1000);
  }
}
