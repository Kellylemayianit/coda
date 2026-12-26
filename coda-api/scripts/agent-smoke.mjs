// End-to-end agent check against a local Worker. It starts a fake OpenAI-compatible model server on :9911 and expects
// the Worker to be started with .dev.vars containing LLM_ROUTES pointing at it, FAKE_KEY=test-key, AGENT_DAILY_CALLS=8
// and CODA_TRAIN_PUBKEY (scripts/run-smoke.sh does all of this).
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8788', KEY = process.env.KEY ?? 'dev-secret', P = '/api/projects/agent1';
const PRIV = process.env.TRAIN_PRIVATE_KEY_FILE;

// ---- fake model server (OpenAI format, SSE for streams) ----
const cut = { summary: 'Cut 1.5s of dead air', ops: [{ op: 'ripple_delete', start: 1000, end: 1045 }] };
const bad = { summary: 'Add a clip', ops: [{ op: 'insert_clip', trackId: 'V1', clip: { assetId: 'rec', start: 10, duration: 50 } }] };
const modelCalls = [];
const fakeModels = http.createServer((req, res) => {
  let raw = ''; req.on('data', (d) => (raw += d)); req.on('end', () => {
    if (req.headers.authorization !== 'Bearer test-key') { res.writeHead(401); return res.end('{}'); }
    const b = JSON.parse(raw); modelCalls.push({ route: b.model, stream: b.stream });
    const user = [...b.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const h = { 'x-request-id': `c${modelCalls.length}` };
    if (b.model === 'shadow') { res.writeHead(200, { ...h, 'content-type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"approve":true,"concerns":[]}' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } })); }
    if (user.includes('PLAINTEXT')) { res.writeHead(200, { ...h, 'content-type': 'text/event-stream' }); return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'It already looks tight.' } }] })}\n\ndata: [DONE]\n\n`); }
    const args = JSON.stringify(user.includes('BADFIRST') && b.model === 'master' ? bad : cut);
    res.writeHead(200, { ...h, 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'On it. ' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'propose_edit', arguments: '' } }] } }] })}\n\n`);
    for (let i = 0; i < args.length; i += 13) res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 13) } }] } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => fakeModels.listen(9911, '127.0.0.1', r));

const call = async (method, path, body) => {
  const res = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const step = (n) => console.log('ok -', n);
const msgs = []; let ws;
const until = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timeout'); };

try {
  await call('POST', P, {});
  ws = new WebSocket(`${BASE.replace('http', 'ws')}${P}/ws?token=${KEY}`);
  ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
  await until(() => msgs.some((m) => m.type === 'hello'));
  await call('POST', P + '/ops', { ops: [{ op: 'add_asset', asset: { id: 'rec', kind: 'video', uri: 'https://x/r.mp4', durationFrames: 6000 } }, { op: 'insert_clip', trackId: 'V1', clip: { id: 'a', assetId: 'rec', start: 0, duration: 3000 } }] });
  const rev0 = (await call('GET', P + '/edl')).json.edl.rev;

  let r = await call('POST', P + '/agent', { message: 'cut the dead air in the middle' });
  assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.applied, false); assert.ok(r.json.proposalId);
  assert.deepEqual(r.json.calls.map((c) => c.purpose), ['master', 'shadow']); assert.equal(r.json.calls[0].provider, 'fake:master');
  assert.equal((await call('GET', P + '/edl')).json.edl.rev, rev0);
  await until(() => msgs.some((m) => m.type === 'agent_done'));
  for (const t of ['agent_status', 'agent_delta', 'proposal', 'agent_done']) assert.ok(msgs.some((m) => m.type === t), `missing ${t}`);
  step('Co-pilot: streamed run ends in a pending proposal, nothing applied');

  r = await call('POST', P + `/proposals/${r.json.proposalId}/accept`, {});
  assert.equal(r.status, 200); assert.equal(r.json.edl.tracks[0].clips.reduce((n, c) => n + c.duration, 0), 3000 - 45);
  step('accepting the proposal applies the cut through the engine');

  assert.equal((await call('PUT', P + '/settings', { trainingOptIn: true })).json.trainingOptIn, true);
  r = await call('POST', P + '/agent', { message: 'BADFIRST tighten it again' });
  assert.equal(r.json.ok, true); assert.deepEqual(r.json.calls.map((c) => c.route), ['master', 'master_retry', 'shadow']);
  step('invalid first attempt is retried on the retry route');

  const exp = (await call('GET', P + '/training-export')).json;
  assert.equal(exp.records.length, 1);
  assert.ok(!JSON.stringify(exp).includes('tighten it again'), 'plaintext leaked into the training log');
  if (PRIV) {
    writeFileSync('/tmp/export.json', JSON.stringify(exp));
    const line = JSON.parse(execFileSync('node', ['scripts/decrypt-training.mjs', '/tmp/export.json', PRIV]).toString().trim().split('\n')[0]);
    assert.ok(line.record.request.includes('tighten it again')); assert.ok(line.record.messages.length >= 3);
    step('training record is ciphertext in the Worker and readable only with the private key');
  }

  await call('PUT', P + '/mode', { mode: 'autopilot' });
  const revA = (await call('GET', P + '/edl')).json.edl.rev;
  r = await call('POST', P + '/agent', { message: 'cut the dead air again' });
  assert.equal(r.json.applied, true); assert.ok((await call('GET', P + '/edl')).json.edl.rev > revA);
  step('Autopilot: reviewed edit applies live');

  await call('PUT', P + '/mode', { mode: 'manual' });
  r = await call('POST', P + '/agent', { message: 'anything' }); assert.equal(r.json.code, 'MODE_MANUAL');
  step('Manual mode blocks the agent');

  await call('PUT', P + '/mode', { mode: 'copilot' });
  r = await call('POST', P + '/agent', { message: 'PLAINTEXT is it ok?' }); assert.equal(r.json.ok, true); assert.equal(r.json.proposalId, undefined);
  r = await call('POST', P + '/agent', { message: 'one more' }); assert.equal(r.json.code, 'BUDGET');
  step('plain-text answers work and the daily budget stops further model calls');

  r = await call('POST', P + '/assets/rec/analyze', {}); // this smoke config has no Workers AI binding
  assert.equal(r.status, 501);
  assert.equal((await call('POST', P + '/assets/nope/analyze', {})).status, 404);
  assert.deepEqual((await call('GET', P + '/analysis')).json.analyses, {});
  step('analysis reports clearly when Workers AI is not bound, and 404s unknown assets');

  assert.equal((await call('DELETE', P + '/training')).json.deleted, 3); // only runs that reached a model are logged
  assert.equal((await call('GET', P + '/training-export')).json.records.length, 0);
  console.log('ALL OK');
} finally { ws?.close(); fakeModels.close(); }
