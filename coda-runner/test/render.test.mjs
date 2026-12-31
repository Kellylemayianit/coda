import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildCommand, parseProgress, RenderError } from '../src/graph.mjs';
import { assertDownloadable } from '../src/download.mjs';
import { renderPlan } from '../src/render.mjs';
import { deliver } from '../src/sink.mjs';

const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
const hasFfmpeg = spawnSync(FFMPEG, ['-version']).status === 0;
const real = { skip: hasFfmpeg ? false : 'ffmpeg is not installed' };
let dir;
const f = (n) => path.join(dir, n);
const run = (...args) => { const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args]); assert.equal(r.status, 0, String(r.stderr)); };
const pixel = (file, t) => {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 20 });
  return [...r.stdout.subarray(0, 3)];
};
const near = (rgb, want, tol = 60) => rgb.every((v, i) => Math.abs(v - want[i]) <= tol);
const meanVolume = (file) => {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-']);
  const m = /mean_volume:\s*(-?[\d.]+|-inf) dB/.exec(String(r.stderr));
  return m ? Number(m[1]) : -Infinity;
};
const clip = (o) => ({ volume: 1, layer: 0, srcIn: 0, ...o });
const base = (video, audio, durationSec) => ({ version: 1, projectId: 'p', rev: 1, quality: 'preview', fps: { num: 30, den: 1 }, width: 320, height: 180, durationSec, video, audio });

before(() => {
  if (!hasFfmpeg) return;
  dir = mkdtempSync(path.join(tmpdir(), 'coda-rt-'));
  run('-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f('red.mp4'));
  run('-f', 'lavfi', '-i', 'color=c=lime:s=160x90:r=30:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f('green.mp4'));
  run('-f', 'lavfi', '-i', 'sine=frequency=880:duration=6', f('voice.wav'));
  run('-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1', '-frames:v', '1', f('blue.png'));
});
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

// ---------- no ffmpeg needed ----------
test('the filter graph contains only numbers and stream labels, and paths are separate arguments', () => {
  const plan = base([clip({ id: 'a', uri: 'u1', kind: 'video', start: 1, duration: 2 })], [], 4);
  const { args, filter } = buildCommand(plan, new Map([['u1', { path: '/tmp/a b; rm -rf x.mp4', hasVideo: true, hasAudio: false }]]), '/tmp/out.mp4');
  assert.ok(args.includes('/tmp/a b; rm -rf x.mp4'));
  assert.doesNotMatch(filter, /rm -rf|\.mp4|tmp|a b/);
  assert.ok(args.includes('-an'));
});
test('refuses inputs that cannot be used', () => {
  const plan = base([clip({ id: 'a', uri: 'u1', kind: 'video', start: 0, duration: 1 })], [], 1);
  assert.throws(() => buildCommand(plan, new Map([['u1', { path: 'x', hasVideo: false, hasAudio: true }]]), 'o'), (e) => e instanceof RenderError && e.code === 'NO_VIDEO_STREAM');
  assert.throws(() => buildCommand(plan, new Map(), 'o'), (e) => e.code === 'MISSING_INPUT');
});
test('progress lines become a fraction', () => {
  assert.equal(parseProgress('frame=1\nout_time_us=2500000\nprogress=continue\n', 5), 0.5);
  assert.equal(parseProgress('progress=end\n', 5), 1);
  assert.equal(parseProgress('nothing useful', 5), null);
});
test('only public https inputs are downloaded unless local files are explicitly allowed', () => {
  for (const u of ['http://cdn.example.com/a.mp4', 'https://127.0.0.1/a', 'https://10.0.0.5/a', 'https://169.254.169.254/x', 'https://localhost/a', 'https://[::1]/a', 'https://u:p@cdn.example.com/a', '/etc/passwd', 'file:///etc/passwd']) {
    assert.throws(() => assertDownloadable(u), RenderError, u);
  }
  assert.equal(assertDownloadable('https://cdn.example.com/a.mp4').kind, 'remote');
  assert.equal(assertDownloadable('/tmp/x.mp4', { allowLocal: true }).kind, 'local');
});
test('without an output command the file is kept locally; with one, its last output line is the address', async () => {
  const d = mkdtempSync(path.join(tmpdir(), 'coda-sink-'));
  writeFileSync(path.join(d, 'f.mp4'), 'x');
  const local = await deliver({ file: path.join(d, 'f.mp4'), projectId: 'p', jobId: 'j1', kind: 'preview' }, { outDir: path.join(d, 'out') });
  assert.match(local, /^file:\/\/.*p-j1-preview\.mp4$/); assert.ok(existsSync(local.replace('file://', '')));
  const url = await deliver({ file: path.join(d, 'f.mp4'), projectId: 'p', jobId: 'j2', kind: 'master' }, { command: 'echo uploading; echo https://cdn.example.com/$CODA_PROJECT/$CODA_JOB.mp4' });
  assert.equal(url, 'https://cdn.example.com/p/j2.mp4');
  rmSync(d, { recursive: true, force: true });
});

// ---------- real FFmpeg ----------
test('renders stacked video, trimmed sources, delayed audio and the right length', real, async () => {
  const plan = base([
    clip({ id: 'r', uri: f('red.mp4'), kind: 'video', start: 0, duration: 4 }),
    clip({ id: 'g', uri: f('green.mp4'), kind: 'video', start: 1, duration: 2, layer: 1 }),
  ], [clip({ id: 'v', uri: f('voice.wav'), kind: 'audio', start: 0, duration: 5 })], 5);
  const seen = [];
  const out = f('out1.mp4');
  const r = await renderPlan(plan, { ffmpeg: FFMPEG, workDir: dir, outPath: out, allowLocal: true, onProgress: (p) => seen.push(p) });
  assert.ok(Math.abs(r.durationSec - 5) < 0.25, `duration ${r.durationSec}`);
  assert.equal(r.hasAudio, true);
  assert.ok(near(pixel(out, 0.5), [255, 0, 0]), 'red at 0.5s');
  assert.ok(near(pixel(out, 2), [0, 255, 0], 90), 'green layer on top at 2s');
  assert.ok(near(pixel(out, 3.5), [255, 0, 0]), 'red again at 3.5s');
  assert.ok(near(pixel(out, 4.6), [0, 0, 0], 40), 'black after the last clip');
  assert.ok(seen.length > 0 && seen.at(-1) <= 1);
});
test('video clips keep their own sound at the clip volume, and volume 0 mutes them', real, async () => {
  const loud = base([clip({ id: 'r', uri: f('red.mp4'), kind: 'video', start: 0, duration: 3 })], [], 3);
  const quiet = base([clip({ id: 'r', uri: f('red.mp4'), kind: 'video', start: 0, duration: 3, volume: 0.1 })], [], 3);
  const muted = base([clip({ id: 'r', uri: f('red.mp4'), kind: 'video', start: 0, duration: 3, volume: 0 })], [], 3);
  const go = (plan, name) => renderPlan(plan, { ffmpeg: FFMPEG, workDir: dir, outPath: f(name), allowLocal: true });
  const a = await go(loud, 'loud.mp4'), b = await go(quiet, 'quiet.mp4'), c = await go(muted, 'muted.mp4');
  assert.equal(a.hasAudio, true); assert.equal(c.hasAudio, false);
  assert.ok(meanVolume(f('quiet.mp4')) < meanVolume(f('loud.mp4')) - 10, 'quiet is clearly quieter');
  assert.ok(b.durationSec > 2.7);
});
test('honours the source offset and shows images', real, async () => {
  const plan = base([
    clip({ id: 'r', uri: f('red.mp4'), kind: 'video', start: 0, duration: 2, srcIn: 2 }),
    clip({ id: 'i', uri: f('blue.png'), kind: 'image', start: 2, duration: 2 }),
  ], [], 4);
  const r = await renderPlan(plan, { ffmpeg: FFMPEG, workDir: dir, outPath: f('out3.mp4'), allowLocal: true });
  assert.ok(Math.abs(r.durationSec - 4) < 0.25);
  assert.ok(near(pixel(f('out3.mp4'), 1), [255, 0, 0]));
  assert.ok(near(pixel(f('out3.mp4'), 3), [0, 0, 255], 90));
});
test('fails clearly on a missing file and on a file with no video', real, async () => {
  await assert.rejects(renderPlan(base([clip({ id: 'x', uri: f('nope.mp4'), kind: 'video', start: 0, duration: 1 })], [], 1), { ffmpeg: FFMPEG, workDir: dir, outPath: f('o.mp4'), allowLocal: true }), (e) => e.code === 'MISSING_INPUT');
  await assert.rejects(renderPlan(base([clip({ id: 'x', uri: f('voice.wav'), kind: 'video', start: 0, duration: 1 })], [], 1), { ffmpeg: FFMPEG, workDir: dir, outPath: f('o.mp4'), allowLocal: true }), (e) => e.code === 'NO_VIDEO_STREAM');
});
