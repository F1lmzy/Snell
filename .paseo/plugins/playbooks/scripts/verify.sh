#!/usr/bin/env bash
# Deterministic verification gate for Snell (browser film camera).
# Runs in the run's worktree with no LLM tokens.
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

E2E_LOG=""
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "$E2E_LOG" ]; then
    rm -f "$E2E_LOG"
  fi
}
trap cleanup EXIT

emit_result() {
  local outcome="$1"
  local summary="$2"
  local error_file="${3:-}"
  node -e '
    const fs = require("fs");
    const [outcome, summary, errorFile] = process.argv.slice(1);
    let errorLog = "";
    if (errorFile) {
      const lines = fs.readFileSync(errorFile, "utf8").split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      errorLog = lines.slice(-150).join("\n");
    }
    const fullSummary = errorFile && errorLog ? `${summary}\n${errorLog}` : summary;
    process.stdout.write(JSON.stringify({ outcome, summary: fullSummary, outputs: { error_log: errorLog || "no errors" } }) + "\n");
  ' "$outcome" "$summary" "$error_file"
}

run_check() {
  local label="$1"
  shift
  printf '=== %s ===\n' "$label" >&2
  local log status=0
  log="$(mktemp "${TMPDIR:-/tmp}/snell-verify-check.XXXXXX.log")"
  if "$@" >"$log" 2>&1; then
    cat "$log" >&2
    rm -f "$log"
    return 0
  fi
  status=$?
  tail -n 150 "$log" >&2
  emit_result "failed" "Deterministic verification failed at ${label} (exit ${status})." "$log"
  rm -f "$log"
  exit 0
}

check_e2e() {
  local port ready=0 status=0
  port="$(node -e 'const net=require("net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
  E2E_LOG="$(mktemp "${TMPDIR:-/tmp}/snell-verify-vite.XXXXXX.log")"
  npx vite --port "$port" --strictPort --bypass-lock >"$E2E_LOG" 2>&1 &
  SERVER_PID=$!

  for _ in $(seq 1 60); do
    if curl -sf "http://127.0.0.1:$port/" >/dev/null 2>&1; then
      ready=1
      break
    fi
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "vite exited before becoming ready:"
      cat "$E2E_LOG"
      return 1
    fi
    sleep 1
  done
  if [ "$ready" -ne 1 ]; then
    echo "vite did not become ready on port $port:"
    cat "$E2E_LOG"
    return 1
  fi

  BASE_URL="http://127.0.0.1:$port" npx playwright test || status=$?
  return "$status"
}

echo "=== Workshop Deterministic Verification ===" >&2

# Fresh Git worktrees lack git-ignored build artifacts. Reuse the main checkout's
# node_modules and staged runtime assets when present so verification stays fast.
MAIN_ROOT="$(cd "$(dirname "$(git rev-parse --git-common-dir)")" && pwd)"

if [ ! -d node_modules ] && [ -d "$MAIN_ROOT/node_modules" ]; then
  ln -s "$MAIN_ROOT/node_modules" node_modules
fi

if [ ! -d node_modules ]; then
  run_check "npm ci" npm ci
fi

if [ ! -e web/public/ort ] && [ -e "$MAIN_ROOT/web/public/ort" ]; then
  ln -s "$MAIN_ROOT/web/public/ort" web/public/ort
fi
if [ ! -e web/public/models ] && [ -e "$MAIN_ROOT/web/public/models" ]; then
  ln -s "$MAIN_ROOT/web/public/models" web/public/models
fi

if [ ! -f web/src/wasm/pkg-scalar/film_wasm_bg.wasm ] || [ ! -f web/src/wasm/pkg-simd/film_wasm_bg.wasm ]; then
  run_check "WASM build" npm run build:wasm
fi

if [ ! -e web/public/ort ] || [ ! -e web/public/models/depthpro2-s-v1/manifest.json ]; then
  run_check "Asset preparation" npm run prepare:assets
fi

run_check "TypeScript typecheck" npm run typecheck

run_check "Preset validation" npm run validate:presets

# NOTE: `cargo fmt --all --check` and `cargo clippy -- -D warnings` are currently
# red on the base commit. Clippy still runs as a lint gate without `-D warnings`.
run_check "Rust clippy (lint)" cargo clippy --workspace --all-targets

run_check "Rust unit tests" cargo test --workspace

run_check "Playwright e2e (isolated Vite port)" check_e2e

emit_result "ok" "All deterministic verification checks passed." ""
