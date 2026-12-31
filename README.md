# Coda

AI-native video editing IDE: one JSON timeline (EDL) edited by humans and agents through validated operations.

| Folder | What it is |
|---|---|
| `coda-edl/` | The data contract: schema, ops, conflict rules, diffs, proposals. Pure TypeScript, 31 tests. |
| `coda-api/` | Cloudflare Worker (Hono) + one Durable Object per project: persistence, revision log, WebSocket sync, modes, proposals, range locks, undo. Also serves the built frontend. 45 tests. |
| `coda-runner/` | The render runner: pulls jobs from Coda, runs FFmpeg, delivers the video. No dependencies except Node and FFmpeg. 9 tests. |
| `coda-web/` | React + Vite + TypeScript frontend: timeline, preview, agent panel, inspector, assets, mobile layout. 5 tests. |
| `.github/workflows/` | `ci.yml` (checks on every PR) and `deploy.yml` (main to staging, tags to production). |
| `docs/DEPLOY.md` | The deployment manual. Start here. |
| `docs/AGENT.md` | How the agent and its model layer work, configuration, privacy and the encrypted training log. |
| `docs/RENDER.md` | How rendering works (plan, jobs, runner) with a step-by-step setup guide. |
| `docs/ANALYSIS.md` | Transcripts and dead-air detection: what it does, input rules, limits. |

## Quick start
```
npm install
cp coda-api/.dev.vars.example coda-api/.dev.vars
npm run build && npm run dev        # http://127.0.0.1:8787  (project: demo, key: dev-secret)
npm test                            # 90 tests across edl (36), api (45), web (5) and runner (9)
bash coda-api/scripts/run-smoke.sh  # local offline end-to-end check against a fake model server
```

## Scripts (repo root)
`dev` Worker + UI, `dev:web` Vite with hot reload, `build` frontend, `typecheck`, `test`, `deploy` (build then deploy production).

## API
All `/api/*` routes require `Authorization: Bearer <CODA_API_KEY>` (or `?token=` for WebSockets). `GET /health` is public.

| | |
|---|---|
| GET /health | public liveness check (no auth) |
| POST /api/projects/:id | create (idempotent) |
| GET /api/projects/:id/edl | current EDL + mode |
| POST /api/projects/:id/ops | `{ops, actor, baseRev?, label?}`; 409 on CONFLICT / RANGE_LOCKED |
| PUT /api/projects/:id/mode | manual, copilot, autopilot |
| POST/GET /api/projects/:id/proposals, GET .../:pid/preview, POST .../:pid/accept `{onlyOps?}`, POST .../:pid/reject | Co-pilot flow |
| GET /api/projects/:id/history, POST /api/projects/:id/revert `{toRev}` | audit and undo/redo |
| GET/POST /api/projects/:id/locks, DELETE .../locks/:lockId | soft range locks |
| GET /api/projects/:id/ws | realtime: `ops`, `lock`, `unlock`, `get`, `ping` |
| POST /api/projects/:id/agent `{message, range?}` | runs the master/shadow agent (501 if no model is configured) |
| POST /api/projects/:id/assets/:assetId/analyze, GET /api/projects/:id/analysis, GET .../assets/:assetId/transcript | transcribe an asset and find dead air |
| GET/PUT /api/projects/:id/settings, GET /api/projects/:id/training-export, DELETE /api/projects/:id/training | training opt-in and ciphertext export |
| POST /api/projects/:id/render `{kind: preview or master}`, GET /api/projects/:id/render, POST .../render/:jobId/approve or cancel | render jobs (a master waits for approval by default); `/compile` is an alias for a master render |
| POST /api/projects/:id/runner/claim, .../runner/jobs/:jobId/progress, complete, fail | runner only, authenticated with `RUNNER_TOKEN` (the user key does not work here) |

Mode rules (enforced on the server): Manual blocks the agent. Co-pilot forces agent changes through proposals. Autopilot lets the agent apply live. Humans always win conflicts.

## Frontend controls
Drag a clip to move it (or across tracks), drag its edges to trim, drag empty lane space to select a range (lock it, cut it, or ask the agent). Keys: Space play/pause, S split at the playhead, Delete remove (Shift+Delete closes the gap), Ctrl/Cmd+Z undo, Shift+Ctrl/Cmd+Z redo, + and - zoom, arrows nudge the playhead.
