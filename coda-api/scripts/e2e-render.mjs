// Full chain: Worker -> render plan -> real runner process -> FFmpeg -> completed job. Needs ffmpeg and a running local Worker.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, existsSync, createReadStream, rmSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8788', KEY = process.env.KEY ?? 'dev-secret', RUNNER = process.env.RUNNER_TOKEN ?? 'runner-secret';
const FF = process.env.FFMPEG ?? 'ffmpeg';
if (spawnSync(FF, ['-version']).status !== 0) { console.log('skip - ffmpeg not installed'); process.exit(0); }
const dir = '/tmp/coda-e2e'; rmSync(dir, { recursive: true, force: true }); mkdirSync(dir + '/out', { recursive: true });
const run = (...a) => assert.equal(spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...a]).status, 0);
run('-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', dir + '/red.mp4');
run('-f', 'lavfi', '-i', 'sine=frequency=880:duration=6', dir + '/voice.wav');
const srv = http.createServer((req, res) => { const f = path.join(dir, path.basename(req.url)); existsSync(f) ? createReadStream(f).pipe(res) : (res.writeHead(404), res.end()); });
await new Promise((r) => srv.listen(9922, '127.0.0.1', r));
const call = async (m, p, b, t = KEY) => { const r = await fetch(BASE + p, { method: m, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, json: await r.json().catch(() => null) }; };
const P = '/api/projects/e2e';
try {
  await call('POST', P, {});
  await call('PUT', P + '/settings', { requireReview: false });
  await call('POST', P + '/ops', { ops: [
    { op: 'add_asset', asset: { id: 'rec', kind: 'video', uri: 'http://127.0.0.1:9922/red.mp4', durationFrames: 150 } },
    { op: 'add_asset', asset: { id: 'vox', kind: 'audio', uri: 'http://127.0.0.1:9922/voice.wav', durationFrames: 180 } },
    { op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start: 0, duration: 120 } },
    { op: 'insert_clip', trackId: 'A1', clip: { id: 'v', assetId: 'vox', start: 0, duration: 120 } },
  ] });
  for (const kind of ['preview', 'master']) {
    const job = (await call('POST', P + '/render', { kind })).json.job;
    // async on purpose: the fixture server lives in this process and must keep serving while the runner downloads
    const out = await new Promise((resolve) => {
      const p = spawn('node', ['../coda-runner/bin/coda-runner.mjs', '--once'], { env: { ...process.env, CODA_URL: BASE, RUNNER_TOKEN: RUNNER, RUNNER_PROJECTS: 'e2e', RUNNER_ID: 'e2e-runner', ALLOW_LOCAL: '1', OUT_DIR: dir + '/out', FFMPEG: FF } });
      let stdout = '', stderr = '';
      const t = setTimeout(() => p.kill('SIGKILL'), 120_000);
      p.stdout.on('data', (d) => (stdout += d)); p.stderr.on('data', (d) => (stderr += d));
      p.on('close', () => { clearTimeout(t); resolve({ stdout, stderr }); });
    });
    const last = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.equal(last.done, job.id, out.stdout + out.stderr);
    const done = (await call('GET', P + `/render/${job.id}`)).json.job;
    assert.equal(done.status, 'done'); assert.equal(done.progress, 1);
    const file = done.output.uri.replace('file://', '');
    assert.ok(existsSync(file) && done.output.bytes > 1000);
    assert.ok(Math.abs(done.output.durationSec - 4) < 0.3, `duration ${done.output.durationSec}`);
    assert.equal(done.output.hasAudio, true);
    const info = spawnSync(FF, ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr;
    assert.match(info, kind === 'preview' ? /854x480/ : /1920x1080/);
    console.log(`ok - ${kind}: runner rendered ${done.output.bytes} bytes, ${done.output.durationSec}s, ${kind === 'preview' ? '854x480' : '1920x1080'}, audio present`);
  }
  console.log('E2E RENDER OK');
} finally { srv.close(); }
