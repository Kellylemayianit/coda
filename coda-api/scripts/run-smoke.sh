#!/usr/bin/env bash
# Runs the end-to-end agent check against `wrangler dev` with a fake model server. Usage: bash scripts/run-smoke.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false CI=1
KP=$(node scripts/gen-training-key.mjs --json)
TMP_DIR=$(mktemp -d /tmp/coda-smoke.XXXXXX)
PRIV_FILE="$TMP_DIR/priv.txt"
DEV_BAK="$TMP_DIR/dev.vars.bak"
STATE_DIR="$TMP_DIR/wrangler-state"
PUB=$(node -e "console.log(JSON.parse(process.argv[1]).publicKey)" "$KP")
node -e "require('fs').writeFileSync(process.argv[1], JSON.parse(process.argv[2]).privateKey)" "$PRIV_FILE" "$KP"
ROUTES='{"master":[{"type":"openai","baseUrl":"http://127.0.0.1:9911/v1","keyEnv":"FAKE_KEY","model":"master","label":"fake"}],"master_retry":[{"type":"openai","baseUrl":"http://127.0.0.1:9911/v1","keyEnv":"FAKE_KEY","model":"master_retry","label":"fake"}],"shadow":[{"type":"openai","baseUrl":"http://127.0.0.1:9911/v1","keyEnv":"FAKE_KEY","model":"shadow","label":"fake"}]}'
if [ -f .dev.vars ]; then cp -f .dev.vars "$DEV_BAK"; fi
cat > .dev.vars <<VARS
CODA_API_KEY=dev-secret
FAKE_KEY=test-key
AGENT_DAILY_CALLS=8
RUNNER_TOKEN=runner-secret
CODA_TRAIN_PUBKEY=$PUB
LLM_ROUTES=$ROUTES
VARS
# `ai` bindings run remotely and need a Cloudflare login, so the offline check uses a copy of the config without it.
cat > wrangler.smoke.jsonc <<CFG
{ "name": "coda-smoke", "main": "src/index.ts", "compatibility_date": "2026-10-01",
  "durable_objects": { "bindings": [{ "name": "PROJECT", "class_name": "ProjectDO" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ProjectDO"] }] }
CFG
npx wrangler dev -c wrangler.smoke.jsonc --port 8788 --persist-to "$STATE_DIR" > "$TMP_DIR/wd.log" 2>&1 &
WRANGLER_PID=$!
cleanup() {
  kill "$WRANGLER_PID" 2>/dev/null || true
  wait "$WRANGLER_PID" 2>/dev/null || true
  rm -f wrangler.smoke.jsonc .dev.vars
  if [ -f "$DEV_BAK" ]; then cp "$DEV_BAK" .dev.vars; fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
for i in $(seq 1 90); do curl -s localhost:8788/health | grep -q ok && break; sleep 1; done
curl -s localhost:8788/health | grep -q ok || { echo "worker did not start"; tail -20 "$TMP_DIR/wd.log"; exit 1; }
export BASE=http://127.0.0.1:8788 KEY=dev-secret RUNNER_TOKEN=runner-secret
TRAIN_PRIVATE_KEY_FILE="$PRIV_FILE" node scripts/agent-smoke.mjs
node scripts/render-smoke.mjs
node scripts/e2e-render.mjs
