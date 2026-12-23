# coda-edl

The data contract for Coda: the Edit Decision List (EDL), the only operations that may change it,
conflict rules, diffs and agent proposals. Pure TypeScript, no I/O, so it runs unchanged inside the
project Durable Object, the MCP server, the render worker and the browser.

## Use

```ts
import { createEmptyEdl, applyOps, previewProposal, acceptProposal } from 'coda-edl';

const edl = createEmptyEdl({ id: 'proj_1' });                  // 30 fps, tracks V1 + A1
const r = applyOps(edl, rawOpsFromTheModel, { actor: 'agent', baseRev: edl.rev });
if (r.ok) save(r.edl);                                          // r.rev, r.changes {created, modified, deleted}
else reply(r.error, currentEdl);                                // code, message, opIndex, currentRev -> agent re-reads and retries
```

`applyOps` validates raw input itself, so model output can be passed straight in.

## Rules

- Time is integer frames (`fps` is a rational). No seconds in the EDL, so no drift.
- Ids are stable. Ops target clip ids, never timestamps.
- One successful batch = exactly one new `rev`. A failure applies nothing (atomic).
- Human wins: an agent op on a clip with `modRev > baseRev` fails with `CONFLICT`. A deleted target fails with `CLIP_NOT_FOUND`.
- Per track: no overlaps, media inside the source asset's length, audio on audio tracks, gap-fills on video tracks.
- Gap-fill nodes are declarative: `{prompt, model, status, promptHash, resolvedAssetId}`. Same prompt+model gives the same `promptHash`, so results are cacheable and regeneration is a prompt change (`set_gap_fill_prompt` resets to `pending`).

## Ops

| op | purpose |
|---|---|
| `insert_clip` | place an asset on a track |
| `trim_clip` | move a clip's start or end edge to a timeline frame (source in-point follows) |
| `split_clip` | cut a media clip in two, contiguous source |
| `move_clip` | change start and optionally track (same kind only) |
| `delete_clip` | remove; `ripple: true` closes the gap on that track |
| `ripple_delete` | remove a time range and close the gap, all tracks by default (keeps sync); splits clips that straddle |
| `set_volume` | 0 to 4 |
| `add_track`, `add_marker`, `add_asset` | structure and asset registration |
| `add_gap_fill`, `set_gap_fill_prompt`, `set_gap_fill_status`, `resolve_gap_fill` | generated-clip lifecycle |

## Proposals (Co-pilot mode)

`previewProposal(edl, proposal, onlyOps?)` dry-runs and returns `diff` (added / removed / changed clips, runtime delta) for the amber UI.
`acceptProposal` applies it with the same conflict rules. `onlyOps` supports "accept selected".

## For the other pieces

- **Durable Object:** keep the current EDL + a revision log; call `applyOps`, persist `r.edl`, broadcast `r.changes`.
- **MCP tools:** generate tool input schemas from `schema/op.schema.json` (`npm run schema` regenerates them).
- **LLM routes:** use `schema/op.schema.json` as the `response_format` / tool schema once Nexura passes tools through; until then ask for JSON and let `applyOps` reject bad output.

## Not in here (by design)

Persistence, WebSocket, undo history (store revisions in the DO), rendering, model calls.

`npm test` (23 tests), `npm run typecheck`, `npm run schema`.
