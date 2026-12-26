#!/usr/bin/env bash
# Runs the end-to-end agent check against `wrangler dev` with a fake model server. Usage: bash scripts/run-smoke.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false CI=1
KP=$(node scripts/gen-training-key.mjs --json)
PUB=$(node -e "console.log(JSON.parse(process.argv[1]).publicKey)" "$KP")
node -e "require('fs').writeFileSync('/tmp/coda-smoke-priv.txt', JSON.parse(process.argv[1]).privateKey)" "$KP"
ROUTES='{"master":[{"type":"openai","baseUrl":"http://127.0.0.1:9911/v1","keyEnv":"FAKE_KEY","model":"master","label":"fake"}],"master_retry":[{"type":"openai","baseUrl":"http://127.0.0.1:9911/v1","keyEnv":"FAKE_KEY","model":"master_retry","label":"fake"}],"shadow":[{"type":"openai","baseUrl":"http://127.0.0.1:9911/v1","keyEnv":"FAKE_KEY","model":"shadow","label":"fake"}]}'
cp -f .dev.vars /tmp/coda-dev-vars.bak 2>/dev/null || true
cat > .dev.vars <<VARS
CODA_API_KEY=dev-secret
FAKE_KEY=test-key
AGENT_DAILY_CALLS=8
CODA_TRAIN_PUBKEY=$PUB
LLM_ROUTES=$ROUTES
VARS
rm -rf .wrangler
# `ai` bindings run remotely and need a Cloudflare login, so the offline check uses a copy of the config without it.
cat > wrangler.smoke.jsonc <<CFG
{ "name": "coda-smoke", "main": "src/index.ts", "compatibility_date": "2026-10-01",
  "durable_objects": { "bindings": [{ "name": "PROJECT", "class_name": "ProjectDO" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ProjectDO"] }] }
CFG
(npx wrangler dev -c wrangler.smoke.jsonc --port 8788 > /tmp/coda-wd.log 2>&1 &)
trap 'pkill -f workerd || true; pkill -f wrangler || true; rm -rf .wrangler; rm -f .dev.vars wrangler.smoke.jsonc; [ -f /tmp/coda-dev-vars.bak ] && cp /tmp/coda-dev-vars.bak .dev.vars || true' EXIT
for i in $(seq 1 90); do curl -s localhost:8788/health | grep -q ok && break; sleep 1; done
curl -s localhost:8788/health | grep -q ok || { echo "worker did not start"; tail -20 /tmp/coda-wd.log; exit 1; }
BASE=http://127.0.0.1:8788 KEY=dev-secret TRAIN_PRIVATE_KEY_FILE=/tmp/coda-smoke-priv.txt node scripts/agent-smoke.mjs
