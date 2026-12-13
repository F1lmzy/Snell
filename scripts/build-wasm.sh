#!/usr/bin/env bash
# Build scalar and SIMD WASM from the same source (spec §5).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f "$HOME/.cargo/env" ] && source "$HOME/.cargo/env"

OUT=web/src/wasm
build() {
  local variant=$1 flags=$2
  RUSTFLAGS="$flags" cargo build -p film-wasm --release --target wasm32-unknown-unknown \
    --target-dir "target/wasm-$variant"
  wasm-bindgen --target web --no-typescript --out-dir "$OUT/pkg-$variant" --out-name film_wasm \
    "target/wasm-$variant/wasm32-unknown-unknown/release/film_wasm.wasm"
  if command -v wasm-opt >/dev/null; then
    wasm-opt -O3 $( [ "$variant" = simd ] && echo --enable-simd ) --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
      "$OUT/pkg-$variant/film_wasm_bg.wasm" -o "$OUT/pkg-$variant/film_wasm_bg.wasm"
  fi
  ls -l "$OUT/pkg-$variant/film_wasm_bg.wasm"
}
build scalar ""
build simd "-C target-feature=+simd128"
