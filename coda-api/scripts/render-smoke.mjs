// Render job lifecycle against a running local Worker: review gate, de-duplication, leases, ownership, cancel, token separation.
import assert from 'node:assert/strict';
const BASE = process.env.BASE ?? 'http://127.0.0.1:8788', KEY = process.env.KEY ?? 'dev-secret', RUNNER = process.env.RUNNER_TOKEN ?? 'runner-secret';
const call = async (method, path, body, token = KEY) => {
  const res = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const step = (n) => console.log('ok -', n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const E = '/api/projects/empty1', P = '/api/projects/render1';
await call('POST', E, {}); await call('POST', P, {});
let r = await call('POST', E + '/render', { kind: 'master' });
assert.equal(r.status, 422); assert.equal(r.json.code, 'PLAN_INVALID'); assert.equal(r.json.problems[0].code, 'EMPTY');
step('an empty timeline is refused with a reason');

await call('POST', P + '/ops', { ops: [
  { op: 'add_asset', asset: { id: 'rec', kind: 'video', uri: 'https://cdn.example.com/rec.mp4', durationFrames: 6000 } },
  { op: 'add_track', id: 'V2', kind: 'video', name: 'V2' },
  { op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start: 0, duration: 300 } },
  { op: 'add_gap_fill', trackId: 'V2', id: 'g', start: 30, duration: 60, prompt: 'x' },
] });
r = await call('POST', P + '/render', { kind: 'master' });
assert.equal(r.status, 422); assert.equal(r.json.problems.find((p) => p.severity === 'error').code, 'GAP_NOT_READY');
r = await call('POST', P + '/render', { kind: 'preview' });
assert.equal(r.status, 200); assert.equal(r.json.job.status, 'queued'); assert.equal(r.json.job.warnings[0].severity, 'warning');
const preview = r.json.job.id;
step('a master refuses an unfinished generated clip; a preview renders it as black with a warning');

assert.equal((await call('POST', P + '/render', { kind: 'preview' })).json.reused, true);
step('identical content is not rendered twice');

assert.equal((await call('POST', P + '/runner/claim', { runnerId: 'r1' }, KEY)).status, 401);
assert.equal((await call('GET', P + '/edl', null, RUNNER)).status, 401);
step('the user key cannot act as a runner, and the runner token cannot read projects');

r = await call('POST', P + '/runner/claim', { runnerId: 'r1', leaseSec: 30 }, RUNNER);
assert.equal(r.status, 200); assert.equal(r.json.job.id, preview); assert.equal(r.json.job.attempts, 1);
assert.equal(r.json.plan.width, 854); assert.equal(r.json.plan.video[0].uri, 'https://cdn.example.com/rec.mp4');
assert.equal((await call('POST', P + '/runner/claim', { runnerId: 'r2' }, RUNNER)).status, 204);
assert.equal((await call('POST', P + `/runner/jobs/${preview}/progress`, { runnerId: 'r2', pct: 0.5 }, RUNNER)).status, 409);
assert.equal((await call('POST', P + `/runner/jobs/${preview}/progress`, { runnerId: 'r1', pct: 0.5, message: 'Encoding' }, RUNNER)).json.job.progress, 0.5);
r = await call('POST', P + `/runner/jobs/${preview}/complete`, { runnerId: 'r1', output: { uri: 'https://cdn.example.com/out.mp4', bytes: 10, durationSec: 10 } }, RUNNER);
assert.equal(r.json.job.status, 'done'); assert.equal(r.json.job.output.uri, 'https://cdn.example.com/out.mp4');
step('claim, progress, ownership and completion');

// master: remove the unfinished gap-fill first, then it needs approval
await call('POST', P + '/ops', { ops: [{ op: 'delete_clip', clipId: 'g' }] });
r = await call('POST', P + '/render', { kind: 'master' });
assert.equal(r.status, 200); assert.equal(r.json.job.status, 'awaiting_approval'); const master = r.json.job.id;
assert.equal((await call('POST', P + '/runner/claim', { runnerId: 'r1' }, RUNNER)).status, 204);
assert.equal((await call('POST', P + `/render/${master}/approve`)).json.job.status, 'queued');
assert.equal((await call('POST', P + `/render/${master}/approve`)).status, 422);
step('a master waits for approval and only then becomes claimable');

r = await call('POST', P + '/runner/claim', { runnerId: 'rA', leaseSec: 1 }, RUNNER); assert.equal(r.json.job.id, master);
await sleep(1400);
r = await call('POST', P + '/runner/claim', { runnerId: 'rB', leaseSec: 30 }, RUNNER);
assert.equal(r.json.job.id, master); assert.equal(r.json.job.attempts, 2);
assert.equal((await call('POST', P + `/runner/jobs/${master}/complete`, { runnerId: 'rA', output: { uri: 'x' } }, RUNNER)).status, 409);
step('a runner that stops reporting loses its lease and the job is retried');

r = await call('POST', P + `/runner/jobs/${master}/fail`, { runnerId: 'rB', error: 'ffmpeg exited with 1', retryable: false }, RUNNER);
assert.equal(r.json.job.status, 'failed'); assert.match(r.json.job.error, /ffmpeg/);
step('a permanent failure is recorded with its message');

r = await call('POST', P + '/render', { kind: 'master', force: true }); const m2 = r.json.job.id;
await call('POST', P + `/render/${m2}/approve`);
await call('POST', P + '/runner/claim', { runnerId: 'rC' }, RUNNER);
assert.equal((await call('POST', P + `/render/${m2}/cancel`)).json.job.status, 'canceled');
r = await call('POST', P + `/runner/jobs/${m2}/progress`, { runnerId: 'rC', pct: 0.2 }, RUNNER);
assert.equal(r.status, 409); assert.equal(r.json.code, 'CANCELED');
step('canceling tells a busy runner to stop');

assert.equal((await call('PUT', P + '/settings', { requireReview: false })).json.requireReview, false);
r = await call('POST', P + '/render', { kind: 'master', force: true }); assert.equal(r.json.job.status, 'queued');
assert.ok((await call('GET', P + '/render')).json.jobs.length >= 4);
step('with review switched off a master queues straight away');
console.log('RENDER OK');
