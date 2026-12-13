import type { ErrorCode } from '../protocol';

/** Stable error codes -> user-facing copy. */
export function errorCopy(code: ErrorCode): { title: string; body: string } {
  switch (code) {
    case 'UNSUPPORTED_FORMAT':
      return { title: 'Unsupported format', body: 'Choose a JPEG, PNG or still WebP photo.' };
    case 'HEIC_UNSUPPORTED':
      return { title: 'HEIC is not supported', body: 'iPhone HEIC photos need converting first — choose a JPEG, PNG or WebP instead.' };
    case 'ANIMATED_IMAGE':
      return { title: 'Animated images are not supported', body: 'Choose a still photo (animated PNG/WebP/GIF will not open).' };
    case 'IMAGE_TOO_LARGE':
      return { title: 'Photo is too large', body: 'The limit is 30 MB, 24 megapixels or 8192 px per side.' };
    case 'DECODE_FAILED':
      return { title: 'Could not read this photo', body: 'The file may be damaged. Try another file.' };
    case 'OUT_OF_MEMORY':
      return { title: 'Ran out of memory', body: 'Try a smaller export size, or close other tabs and retry.' };
    case 'ENCODE_FAILED':
      return { title: 'Export failed', body: 'Encoding did not finish. Try again, or pick a smaller size.' };
    case 'WASM_UNAVAILABLE':
      return { title: 'Processing engine failed to start', body: 'WebAssembly is required. Try a current browser version.' };
    case 'PRESET_INVALID':
      return { title: 'A preset failed to load', body: 'A look asset is missing or damaged. Reload the page.' };
    case 'DEPTH_FAILED':
      return { title: 'Depth analysis failed', body: 'Lens mode needs the depth model. Check your connection and retry — your film edit is kept.' };
    case 'CANCELLED':
      return { title: 'Cancelled', body: '' };
    case 'INTERNAL':
      return { title: 'Something went wrong', body: 'Please retry. Your current edit is kept.' };
  }
}
