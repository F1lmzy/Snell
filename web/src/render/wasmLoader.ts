/**
 * WASM engine loader: SIMD detection via WebAssembly.validate, fallback to
 * scalar on failure. One Engine per worker; callers must re-acquire
 * typed-array views after every call (memory growth invalidates them).
 */
import type { EngineApi } from '../engine/types';

// Minimal module using v128.const (SIMD). Invalid where SIMD is unsupported.
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1,
  8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

export function simdSupported(): boolean {
  try {
    return (
      typeof WebAssembly === 'object' &&
      typeof WebAssembly.validate === 'function' &&
      WebAssembly.validate(SIMD_PROBE)
    );
  } catch {
    return false;
  }
}

export interface LoadedEngine {
  engine: EngineApi;
  simd: boolean;
  version: string;
}

export async function loadEngine(): Promise<LoadedEngine> {
  const simd = simdSupported();
  if (simd) {
    try {
      const [mod, wasmUrl] = await Promise.all([
        import('../wasm/pkg-simd/film_wasm.js'),
        import('../wasm/pkg-simd/film_wasm_bg.wasm?url'),
      ]);
      await mod.default({ module_or_path: wasmUrl.default });
      const engine = new mod.Engine();
      return { engine, simd: true, version: mod.version() };
    } catch (e) {
      console.warn('[wasm] SIMD init failed, falling back to scalar', e);
    }
  }
  const [mod, wasmUrl] = await Promise.all([
    import('../wasm/pkg-scalar/film_wasm.js'),
    import('../wasm/pkg-scalar/film_wasm_bg.wasm?url'),
  ]);
  await mod.default({ module_or_path: wasmUrl.default });
  const engine = new mod.Engine();
  return { engine, simd: false, version: mod.version() };
}
