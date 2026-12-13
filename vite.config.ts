import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./web', import.meta.url));

/**
 * Dev-only: ONNX Runtime Web dynamic-imports its WASM backend glue from
 * `wasmPaths` at runtime. The staged copy lives in web/public (served
 * verbatim in prod), but Vite dev refuses to load /public files as modules.
 * Resolve those imports to the identical npm dist files (transformable).
 * Prod builds are unaffected (plugin applies to serve only).
 */
function ortDevResolve(): Plugin {
  return {
    name: 'ort-dev-resolve',
    apply: 'serve',
    resolveId(id) {
      const m = /^\/ort\/[^/]+\/([A-Za-z0-9_.-]+\.mjs)$/.exec(id);
      if (m) return fileURLToPath(new URL(`./node_modules/onnxruntime-web/dist/${m[1]}`, import.meta.url));
      return null;
    },
  };
}

export default defineConfig({
  root,
  base: '/',
  publicDir: fileURLToPath(new URL('./web/public', import.meta.url)),
  plugins: [react(), ortDevResolve()],
  worker: { format: 'es' },
  // Resolve the extern-wasm ONNX Runtime build: it dynamic-imports the WASM
  // backend + binary from `wasmPaths` at runtime (same-origin /ort/ files)
  // instead of bundling a duplicate 14.8 MB .wasm asset.
  resolve: { conditions: ['onnxruntime-web-use-extern-wasm'] },
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: {
    fs: { allow: [fileURLToPath(new URL('.', import.meta.url))] },
  },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
});
