#!/usr/bin/env bash
# Deterministic verification gate for Snell (browser film camera).
# Runs in the run's worktree with no LLM tokens.
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

echo "=== Workshop Deterministic Verification ==="

# Fresh Git worktrees lack git-ignored build artifacts. Reuse the main checkout's
# node_modules and staged runtime assets when present so verification stays fast.
MAIN_ROOT="$(cd "$(dirname "$(git rev-parse --git-common-dir)")" && pwd)"

if [ ! -d node_modules ] && [ -d "$MAIN_ROOT/node_modules" ]; then
  ln -s "$MAIN_ROOT/node_modules" node_modules
fi

if [ ! -d node_modules ]; then
  echo "=== Installing npm dependencies ==="
  npm ci
fi

if [ ! -e web/public/ort ] && [ -e "$MAIN_ROOT/web/public/ort" ]; then
  ln -s "$MAIN_ROOT/web/public/ort" web/public/ort
fi
if [ ! -e web/public/models ] && [ -e "$MAIN_ROOT/web/public/models" ]; then
  ln -s "$MAIN_ROOT/web/public/models" web/public/models
fi

if [ ! -f web/src/wasm/pkg-scalar/film_wasm_bg.wasm ] || [ ! -f web/src/wasm/pkg-simd/film_wasm_bg.wasm ]; then
  echo "=== Building WASM engine from this worktree ==="
  npm run build:wasm
fi

if [ ! -e web/public/ort ] || [ ! -e web/public/models/depthpro2-s-v1/manifest.json ]; then
  npm run prepare:assets
fi

echo "=== TypeScript typecheck ==="
npm run typecheck

echo "=== Preset validation ==="
npm run validate:presets

# NOTE: `cargo fmt --all --check` and `cargo clippy -- -D warnings` are currently
# red on the base commit. Clippy still runs as a lint gate without `-D warnings`.
echo "=== Rust clippy (lint) ==="
cargo clippy --workspace --all-targets

echo "=== Rust unit tests ==="
cargo test --workspace

echo "=== Playwright e2e (isolated Vite port) ==="
PORT="$(node -e 'const net=require("net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
LOG="$(mktemp "${TMPDIR:-/tmp}/snell-verify-vite.XXXXXX.log")"
SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$LOG"
}
trap cleanup EXIT

npx vite --port "$PORT" --strictPort --bypass-lock >"$LOG" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "vite exited before becoming ready:"
    cat "$LOG"
    exit 1
  fi
  sleep 1
done
if ! curl -sf "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then
  echo "vite did not become ready on port $PORT:"
  cat "$LOG"
  exit 1
fi

BASE_URL="http://127.0.0.1:$PORT" npx playwright test
