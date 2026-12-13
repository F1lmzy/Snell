declare module '*pkg-scalar/film_wasm.js' {
  type InitInput =
    | string
    | URL
    | Request
    | BufferSource
    | { module_or_path?: string | URL | Request | BufferSource };
  const init: (moduleOrPath?: InitInput) => Promise<unknown>;
  export default init;
  export const Engine: new () => import('../engine/types').EngineApi;
  export function version(): string;
}

declare module '*pkg-simd/film_wasm.js' {
  type InitInput =
    | string
    | URL
    | Request
    | BufferSource
    | { module_or_path?: string | URL | Request | BufferSource };
  const init: (moduleOrPath?: InitInput) => Promise<unknown>;
  export default init;
  export const Engine: new () => import('../engine/types').EngineApi;
  export function version(): string;
}

declare module '*pkg-scalar/film_wasm_bg.wasm?url' {
  const url: string;
  export default url;
}

declare module '*pkg-simd/film_wasm_bg.wasm?url' {
  const url: string;
  export default url;
}
