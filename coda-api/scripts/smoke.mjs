// End-to-end check against `wrangler dev`. Usage: BASE=http://127.0.0.1:8787 KEY=dev-secret node scripts/smoke.mjs
import assert from 'node:assert/strict';
const BASE = process.env.BASE ?? 'http://127.0.0.1:8787', KEY = process.env.KEY ?? 'dev-secret', P = '/api/projects/demo';
const call = async (method, path, body, key = KEY) => {
  const res = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const ws = (actor = 'human') => new Promise((resolve) => {
  const s = new WebSocket(`${BASE.replace('http', 'ws')}${P}/ws?token=${KEY}&actor=${actor}`);
  s.msgs = []; s.onmessage = (e) => s.msgs.push(JSON.parse(e.data)); s.onopen = () => resolve(s);
});
const until = async (fn, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timeout'); };
const asset = (id, kind, d) => ({ op: 'add_asset', asset: { id, kind, uri: `mem://${id}`, durationFrames: d } });
const step = (n) => console.log('ok -', n);

assert.equal((await call('GET', P + '/edl', null, 'wrong')).status, 401); step('rejects a bad key');
let r = await call('POST', P, {}); assert.equal(r.status, 200); assert.equal(r.json.edl.rev, 0); assert.equal(r.json.mode, 'copilot'); step('project created in co-pilot mode');
r = await call('POST', P + '/ops', { ops: [asset('rec', 'video', 3000), asset('broll', 'video', 300), { op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start: 0, duration: 600 } }] });
assert.equal(r.json.rev, 1); step('human ops apply as one revision');

const A = await ws(), B = await ws();
await until(() => A.msgs.some((m) => m.type === 'hello') && B.msgs.some((m) => m.type === 'hello'));
A.send(JSON.stringify({ type: 'ops', reqId: 1, ops: [{ op: 'trim_clip', clipId: 'a', edge: 'end', frame: 500 }] }));
await until(() => A.msgs.some((m) => m.reqId === 1 && m.ok)); await until(() => B.msgs.some((m) => m.type === 'rev' && m.rev === 2));
step('websocket edit reaches the other tab');

r = await call('POST', P + '/ops', { actor: 'agent', baseRev: 2, ops: [{ op: 'set_volume', clipId: 'a', volume: 0.5 }] });
assert.equal(r.json.error.code, 'MODE_REQUIRES_PROPOSAL'); step('co-pilot blocks direct agent edits');

r = await call('POST', P + '/proposals', { baseRev: 2, summary: 'cover pricing', ops: [{ op: 'add_gap_fill', trackId: 'V1', id: 'g1', start: 600, duration: 90, prompt: 'dashboard timelapse' }] });
assert.equal(r.status, 200); assert.equal(r.json.autoApplied, false); assert.equal(r.json.preview.diff.added[0].id, 'g1');
const pid = r.json.proposal.id; step('proposal created with a diff preview');

await call('POST', P + '/ops', { ops: [{ op: 'set_volume', clipId: 'a', volume: 0.8 }] }); // human edits after agent read rev 2
r = await call('POST', P + `/proposals/${pid}/accept`, {}); assert.equal(r.status, 200); step('accept works when no targeted clip changed');

r = await call('POST', P + '/proposals', { baseRev: 2, ops: [{ op: 'set_volume', clipId: 'a', volume: 0.1 }] });
r = await call('POST', P + `/proposals/${r.json.proposal.id}/accept`, {}); assert.equal(r.status, 409); assert.equal(r.json.error.code, 'CONFLICT'); assert.ok(r.json.edl.rev >= 3);
step('stale proposal gets CONFLICT plus current state (human wins)');

A.send(JSON.stringify({ type: 'lock', reqId: 2, start: 0, end: 300 }));
await until(() => A.msgs.some((m) => m.reqId === 2 && m.ok));
r = await call('PUT', P + '/mode', { mode: 'autopilot' }); assert.equal(r.json.mode, 'autopilot');
let cur = (await call('GET', P + '/edl')).json.edl;
r = await call('POST', P + '/ops', { actor: 'agent', baseRev: cur.rev, ops: [{ op: 'set_volume', clipId: 'a', volume: 0.3 }] });
assert.equal(r.status, 409); assert.equal(r.json.error.code, 'RANGE_LOCKED'); step('autopilot agent is stopped by a human range lock');
A.close(); await until(async () => true); await new Promise((r) => setTimeout(r, 300));
cur = (await call('GET', P + '/edl')).json.edl;
r = await call('POST', P + '/ops', { actor: 'agent', baseRev: cur.rev, ops: [{ op: 'set_volume', clipId: 'a', volume: 0.3 }] });
assert.equal(r.status, 200); step('lock released on disconnect, autopilot agent applies live');

const h = (await call('GET', P + '/history')).json.revisions; assert.ok(h.length >= 5);
const before = (await call('GET', P + '/edl')).json.edl.rev;
r = await call('POST', P + '/revert', { toRev: 1 }); assert.equal(r.json.rev, before + 1); assert.equal(r.json.edl.tracks[0].clips[0].duration, 600);
step('revert restores rev 1 as a new revision'); B.close();
console.log('ALL OK');
