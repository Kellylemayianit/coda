# Coda deployment manual

Coda ships as **one Cloudflare Worker** named `coda`. It serves the API (`/api/*`), one Durable Object per project, and the built frontend (`coda-web/dist`) as static assets. Staging is a separate Worker, `coda-staging`, with its own Durable Objects, so staging data never touches production.

| Environment | Worker | Deployed when |
|---|---|---|
| staging | `coda-staging` | every push to `main` (GitHub Actions) |
| production | `coda` | a tag like `v0.1.0` is pushed, or a manual run |

## 0. What you need
- Node 22 and npm
- A Cloudflare account (SQLite-backed Durable Objects are what Coda uses; check that your plan allows them)
- A GitHub repository with this folder at its root (the `.github/` folder must be at the repo root)

## 1. Run it locally
```
npm install
cp coda-api/.dev.vars.example coda-api/.dev.vars     # sets CODA_API_KEY=dev-secret
npm run build                                          # builds the frontend into coda-web/dist
npm run dev                                            # Worker + UI on http://127.0.0.1:8787
```
Open the URL, enter project `demo` and API key `dev-secret`.

For UI work with hot reload, run `npm run dev` in one terminal and `npm run dev:web` in another, then open http://localhost:5173 (it proxies `/api` and WebSockets to :8787).

End-to-end check of the API: `cd coda-api && npm run smoke` while the Worker is running.

## 2. One-time Cloudflare setup
1. **Account ID.** Cloudflare dashboard, Workers & Pages, the Account ID is shown on the right. Copy it.
2. **API token.** My Profile, API Tokens, Create Token, use the **Edit Cloudflare Workers** template, limit it to your account. Copy the token once; Cloudflare will not show it again.
3. **Choose your API keys.** Make two long random strings, one for staging and one for production (for example `openssl rand -base64 32`). These are the `CODA_API_KEY` values users type into the Connect screen. Keep them in your password manager.

## 3. First deploy by hand (recommended before wiring CI)
```
npm ci
npm run build
cd coda-api
npx wrangler login                                   # opens the browser once
npx wrangler secret put CODA_API_KEY --env staging   # paste the staging key
npx wrangler deploy --env staging
```
Wrangler prints the URL (`https://coda-staging.<your-subdomain>.workers.dev`). Check it:
```
curl https://coda-staging.<your-subdomain>.workers.dev/health
```
Then open the URL in a browser, connect with the staging key, drag a range on the timeline, and use **More, Dev: simulate agent proposal** to confirm the Co-pilot flow.

For production, repeat with `--env=""` instead of `--env staging` (the empty string means the top-level Worker named `coda`):
```
npx wrangler secret put CODA_API_KEY --env=""
npx wrangler deploy --env=""
```
(The `--env` flag is explicit on purpose: the config defines a staging environment, so Wrangler asks you to say which one you mean.)

## 4. Connect GitHub Actions
Repository Settings, **Secrets and variables, Actions**:

| Name | Type | Value |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | secret | the token from step 2 |
| `CLOUDFLARE_ACCOUNT_ID` | secret | the account ID from step 2 |

Settings, **Environments**: create `staging` and `production`. In each, add:

| Name | Type | Value |
|---|---|---|
| `CODA_API_KEY` | environment secret | that environment's key (the workflow pushes it to the Worker on each deploy) |
| `STAGING_URL` / `PRODUCTION_URL` | environment variable (optional) | the Worker URL, so the workflow runs a `/health` check after deploying |

On the `production` environment, add **Required reviewers** if you want a manual approval before each production deploy.

## 5. How changes flow
- **Pull request:** `CI` runs typecheck, tests, the frontend build, and a dry-run of both Worker bundles. Nothing is deployed.
- **Merge to `main`:** `Deploy` runs the same checks, then deploys to **staging**.
- **Release:** `git tag v0.1.0 && git push origin v0.1.0` deploys to **production**.
- **Manual:** Actions tab, Deploy, Run workflow, choose staging or production.

## 6. Rotating the API key
Change the `CODA_API_KEY` environment secret in GitHub and re-run the deploy, or run `wrangler secret put CODA_API_KEY --env staging` by hand. Everyone must enter the new key on the Connect screen.

## 7. Rollback and logs
**Reading live logs.** Two things trip people up: `--env` takes the environment's *name in the config* (`staging`), not the Worker's name (`coda-staging`), and Wrangler reads its config from the folder you are in, which is `coda-api/`. Either of these works:
```
cd coda-api && npx wrangler tail --env staging            # config found here, env name staging
npx wrangler tail coda-staging --format pretty            # from anywhere: the Worker name, no --env
```
Leave it running, then use the app; each request and error scrolls past. Production is `npx wrangler tail coda`. Past logs are in the dashboard under Workers, `coda-staging`, Observability. GitHub build and deploy output is in the repository's Actions tab.

Other useful commands:
```
npx wrangler versions list --env staging
npx wrangler rollback --env staging          # to the previous version, or pass a version id
npx wrangler tail --env staging              # live logs
```
Rollback changes code only. Project data lives in the Durable Objects and is not rolled back. Inside a project, use **Undo** or the revision history for data.

## 8. Durable Object rules (important)
- Never rename or delete the `ProjectDO` class without a migration. Changing a class name without a new entry in `migrations` loses access to existing project data.
- To change storage format, keep the code backwards compatible with old rows, or add a new migration tag (`v2`) in `wrangler.jsonc` and handle the conversion in code.
- The same `migrations` list is repeated under `env.staging` because Wrangler does not inherit it.

## 9. Custom domain
Add to `wrangler.jsonc` (top level for production, and under `env.staging` for staging):
```
"routes": [{ "pattern": "coda.example.com", "custom_domain": true }]
```
The domain's DNS must be on Cloudflare. Redeploy.

## 10. Models and speech (Workers AI)
`wrangler.jsonc` already has the `ai` binding for both environments, so the agent's models and speech-to-text work after the first deploy with no keys to set. See `docs/AGENT.md` for the default routes, how to change them, and what to verify on a live deploy.

- **Local development:** `ai` bindings run on Cloudflare, so `npm run dev` asks you to `npx wrangler login` and the calls use your account. To test everything else offline, run `bash coda-api/scripts/run-smoke.sh`, which uses a fake model server and a config without the binding.
- **Optional secrets:** `CODA_TRAIN_PUBKEY` for the encrypted training log (`npx wrangler secret put CODA_TRAIN_PUBKEY --env staging`), and a key per extra OpenAI-compatible target you add to `LLM_ROUTES`.
- **Budgets:** `AGENT_DAILY_CALLS`, `AGENT_MAX_ROUNDS` and `ANALYSIS_DAILY` are optional vars.

## 10b. The render runner
Rendering needs a runner and a secret: `npx wrangler secret put RUNNER_TOKEN --env staging`. Setup, security and troubleshooting are in `docs/RENDER.md`.

## 11. Why a Worker and not Pages
The Worker already hosts the Durable Objects, so serving the frontend from it as static assets keeps one deploy, one URL, no CORS, and one set of secrets. Pages would add a second project and a cross-origin API. If you ever want the frontend separate, set `CODA_ORIGINS` on the Worker to its origin and deploy `coda-web/dist` anywhere.

## 12. Troubleshooting
| Symptom | Cause and fix |
|---|---|
| Chat says no model is configured | The `AI` binding is missing from the deployed config, or `LLM_ROUTES` removed every usable target. |
| Connect screen says "Server has no CODA_API_KEY secret" | The secret was never set on that environment. Run the `secret put` command or re-run the deploy workflow. |
| "Wrong API key" | You entered the other environment's key. |
| `wrangler deploy` says the assets directory does not exist | Run `npm run build` first (CI does this for you). |
| Wrangler asks which environment | Pass `--env staging` or `--env=""`. |
| UI loads but stays "offline" | WebSockets blocked by a proxy, or the key was changed. Reconnect from More, Disconnect. |
| Edits fail with `CONFLICT` | Working as intended: someone changed those clips after the agent read the timeline. |
| Edits fail with `RANGE_LOCKED` | A human has the range locked. Locks expire after 60 seconds or when the tab closes. |
| Action fails at "Deploy" with an authentication error | The token is missing the Workers edit permission or targets another account. Recreate it with the template in step 2. |

## 13. Current limits
One shared API key (no per-user accounts yet; WebSocket `?actor=` and lock deletion trust the caller), no uploads (assets are registered by URL), rendering needs a runner you start yourself (`docs/RENDER.md`; no hosted runner or storage yet), speech analysis works directly on audio only unless the `MEDIA` binding is enabled (25 MB raw / base64 Worker memory ceiling), no audio or image playback in the preview yet, chat and undo history reset on UI reload, and the agent and analysis depend on live Workers AI verification (section 10). Dev tools include a simulated agent proposal so the Co-pilot flow can be tried now.
