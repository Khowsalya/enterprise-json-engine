import { QueryError } from '../core/query-error.js';
const encoder = new TextEncoder();
export const byteLength = text => encoder.encode(text).byteLength;
export const now = () => globalThis.performance.now();
export async function readResponseText(response, maxBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new QueryError('PROVIDER_RESPONSE_LIMIT_EXCEEDED');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function hash(text) {
    if (!globalThis.crypto?.subtle) throw new QueryError('PLATFORM_UNAVAILABLE', 'Web Crypto requires a secure context');
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(text));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
