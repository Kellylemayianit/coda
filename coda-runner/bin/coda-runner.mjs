#!/usr/bin/env node
import { hostname } from 'node:os';
import { CodaClient, loop, runOnce } from '../src/runner.mjs';

const env = process.env;
const need = (k) => { if (!env[k]) { console.error(`Missing ${k}. See coda-runner/README.md`); process.exit(1); } return env[k]; };
const cfg = {
  projects: need('RUNNER_PROJECTS').split(',').map((s) => s.trim()).filter(Boolean),
  runnerId: env.RUNNER_ID ?? `${hostname()}-${process.pid}`,
  ffmpeg: env.FFMPEG ?? 'ffmpeg',
  outDir: env.OUT_DIR ?? './out',
  outputCommand: env.OUTPUT_COMMAND,
  allowLocal: env.ALLOW_LOCAL === '1',
  pollSeconds: Number(env.POLL_SECONDS ?? 5),
  leaseSec: Number(env.LEASE_SECONDS ?? 90),
};
const client = new CodaClient(need('CODA_URL'), need('RUNNER_TOKEN'));
if (process.argv.includes('--once')) {
  for (const p of cfg.projects) console.log(JSON.stringify(await runOnce(client, p, cfg)));
} else {
  const ac = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => ac.abort());
  await loop(client, cfg, console.log, ac.signal);
}
