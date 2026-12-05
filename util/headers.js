// Shared source of truth for the CORS/security headers returned by both
// functions. netlify.toml keeps a matching copy of the four security-header
// values for static files only; Netlify does not apply [[headers]] rules to
// function responses. tests/health.test.js keeps the static copy in parity.
// Static assets get their Cache-Control from netlify.toml, not from here.

// Cross-origin callers can only read response headers outside the CORS-safelisted
// set when they are listed in Access-Control-Expose-Headers. These are the
// telemetry headers set by getOutputHeaders() in functions/index.js; a test in
// tests/integration.test.js fails if the two lists drift apart.
const EXPOSED_HEADERS = [
  "x-bh-backend",
  "x-bh-version",
  "x-bh-api",
  "x-bh-features",
  "x-bh-original-size",
  "x-bh-compressed-size",
  "x-bh-bytes-saved",
  "x-original-size",
  "x-compressed-size",
  "x-bytes-saved",
].join(", ");

export const BASE_HEADERS = Object.freeze({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "Content-Type",
  "access-control-expose-headers": EXPOSED_HEADERS,
  "access-control-max-age": "86400",
  "cross-origin-resource-policy": "cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
});

// Content type of every plain-text reply (image-endpoint errors, the handshake
// and the health endpoint's 405), so the literal lives in one place.
export const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8";

export function createResponse(statusCode, body = "", headers = {}) {
  return {
    statusCode,
    headers: { ...BASE_HEADERS, ...headers },
    body,
  };
}
