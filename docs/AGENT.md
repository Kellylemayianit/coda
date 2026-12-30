# Agent orchestration

The chat panel talks to `POST /api/projects/:id/agent`. The Worker runs a two-model loop and feeds the result into the same proposal and revision machinery the UI uses. Coda is fully self-contained: it talks to models through its own small interface (`src/llm/`), not through any external gateway.

## How one message flows
1. The Worker reads the project's mode, the current timeline (remembering the revision), and any speech analysis (see `docs/ANALYSIS.md`).
2. **Master** (route `master`) gets a compact, id-rich summary of the timeline, suggested dead-air cuts and transcript excerpts when available, plus your request and one tool, `propose_edit`, whose argument schema is the engine's own op schema. Text it writes streams into the chat.
3. The proposed ops are **dry-run through the engine** (free, deterministic). A rejection (overlap, unknown clip, stale target) goes back to the model as the tool result. Retries use route **`master_retry`**, so a different model gets a turn.
4. If the timeline changed while the model was thinking, the model is told and re-plans against the new state.
5. **Shadow** (route `shadow`) reviews the result, but only when worth the call: always in Autopilot, and in Co-pilot only for destructive edits (`ripple_delete`, `delete_clip`). It answers in strict JSON `{approve, concerns}`.
   - Autopilot fails closed: no usable review means nothing is applied.
   - Co-pilot proceeds, with the concerns attached to the proposal summary.
6. The edit is submitted: a pending proposal in Co-pilot, applied live in Autopilot. Manual mode refuses to run.
7. Events (`agent_status`, `agent_delta`, `agent_done`, `proposal`) reach every open tab over the WebSocket. The final event lists which model served each call ("served by").

Limits: 3 model rounds per message (`AGENT_MAX_ROUNDS`), a per-project daily call budget (`AGENT_DAILY_CALLS`, default 100), a tool schema identical to the one the engine enforces, and a system prompt that treats names, prompts and transcripts as data. The agent can only ever produce ops.

## Models: `src/llm/`
- `types.ts`: the whole contract (`LlmPort.chat`): messages, tools, optional streaming, JSON-schema responses.
- `workersai.ts`: Workers AI through the `AI` binding. No API key. Handles both response shapes Workers AI models use, and both tool formats (`toolFormat: "openai"` or `"flat"` per target) and can switch streaming off per model.
- `openai.ts`: any OpenAI-compatible endpoint (OpenRouter, NVIDIA, Google's compatibility layer, Workers AI's REST endpoint, a local server).
- `router.ts`: maps a route to an ordered list of models. Falls through on 429, 5xx, unknown model and bad tool support; remembers cooldowns (honouring `Retry-After`); applies optional per-model `rpm`; never switches model once text has started streaming. `config.ts` caches the router per Worker isolate (keyed by route config, `AI` binding, and key presence) so guard state persists across requests on that isolate; move it into a small Durable Object if you need exact global limits.
- `config.ts`: defaults and the `LLM_ROUTES` override.

Default routes use three different model families so the editor, the retry and the reviewer do not share blind spots:

| Route | First choice | Then |
|---|---|---|
| `master` | `@cf/openai/gpt-oss-120b` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |
| `master_retry` | `@cf/qwen/qwen3.8-27b` | llama 3.3 70B |
| `shadow` | `@cf/google/gemma-4-26b-a4b-it` | `@cf/qwen/qwen3.8-27b` |

Check these ids against the Workers AI catalogue, and each model page for "Paid access required". An unavailable model just falls through to the next one, so the agent still works with whatever is reachable.

Override with `LLM_ROUTES` (JSON). Example adding an OpenRouter fallback (the key is a secret named by `keyEnv`):
```
{"master":[{"type":"workers-ai","model":"@cf/openai/gpt-oss-120b"},
           {"type":"openai","baseUrl":"https://openrouter.ai/api/v1","keyEnv":"OPENROUTER_KEY","model":"<a tool-capable model>","rpm":15}]}
```
Only the routes you list are replaced. Targets whose binding or key is missing are skipped.

## First thing to verify on a live deploy
Workers AI model output formats are the one part I could not test offline. The adapter accepts both known shapes and has unit tests for each, but run one real chat per route after deploying. If a model misbehaves with tools or streaming, set `"toolFormat":"flat"` or `"stream":false` on its target, or point it at the Workers AI REST endpoint through an `openai` target.

## Configuration
| Name | Kind | Purpose |
|---|---|---|
| `AI` | binding (`ai` in `wrangler.jsonc`) | Workers AI: models and speech-to-text. |
| `LLM_ROUTES` | var, optional | Route overrides (above). |
| `AGENT_DAILY_CALLS` | var, optional | Model calls per project per day (default 100). |
| `AGENT_MAX_ROUNDS` | var, optional | Default 3. |
| `ANALYSIS_DAILY` | var, optional | Transcriptions per project per day (default 20). |
| `CODA_TRAIN_PUBKEY` | secret, optional | Enables the encrypted training log. |
| other keys | secrets | Only for `openai` targets, named by `keyEnv`. |

## What is stored where
| Where | What | Notes |
|---|---|---|
| Project Durable Object, `agent_runs` | Your message, the reply, mode, call ids and models | Last 30 days, used for chat context (last 6 turns). Encrypted at rest by Cloudflare's platform, readable by the Worker. |
| Project Durable Object, `training_log` | Sealed training records | Opt-in per project. Encrypted before storage with a public key. The Worker cannot decrypt them. |
| Model host | The prompt, while the model runs | Unavoidable for any hosted model. Workers AI models are hosted by Cloudflare; some model pages state zero data retention. If you add OpenRouter, NVIDIA or Google targets, their providers see prompts too, so check their terms. |

## The training log
Opt-in only: the project owner ticks "Contribute agent chats to training" in the top bar menu, and it only works when `CODA_TRAIN_PUBKEY` is set. Each record holds the request, the full model conversation, the final ops and the outcome. Runs that never reached a model (Manual mode, budget used up) are not logged.

**Protection.** Each record gets a fresh AES-256-GCM key, wrapped with an RSA public key. The Worker holds only the public key, so it can write records but never read them. Whoever holds the private key (your training pipeline) can read all of them, so treat it like a production credential.

```
node coda-api/scripts/gen-training-key.mjs                  # prints a public and a private key
npx wrangler secret put CODA_TRAIN_PUBKEY --env staging     # paste the PUBLIC key only
# later, offline:
curl -H "Authorization: Bearer $KEY" https://<worker>/api/projects/<id>/training-export > export.json
node coda-api/scripts/decrypt-training.mjs export.json private-key.txt
```

**Erasure.** `DELETE /api/projects/:id/training` removes a project's records. Retiring a key makes older ciphertext unreadable. Tell users what is collected and give them the toggle; do not turn it on for people who have not agreed.

**Decentralised storage later.** Keep the ciphertext-only design: write the same sealed records elsewhere, never keys. Immutable networks cannot honour deletion, so only store ciphertext there if you can destroy the key (crypto-shredding): use per-project or per-period keys, not one key for everything.

## Testing
- `npm test` runs the orchestrator against a scripted fake model server (streaming, retries, shadow policy, budget, stale timeline, encryption), the router (fallback, cooldown, rpm, no mid-stream switch), both adapters, and the analysis code.
- `bash coda-api/scripts/run-smoke.sh` runs the real Worker locally against a fake OpenAI-compatible server: Co-pilot and Autopilot runs, retries, the encrypted training log round trip, mode and budget rules.

## Known limits
The request stays open while the agent works (it ends if the browser tab closes mid-run). Context is the last 6 turns plus the timeline and analysis. The Crew panel is still a static preview. Model behaviour is untested against live Workers AI.
