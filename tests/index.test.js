// Handler tests that terminate before any network I/O: missing/invalid url,
// private hosts, method handling, shared headers. Fetch-path behaviour is
// covered by tests/integration.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  handler,
  buildFallbackWidths,
  getFallbackQuality,
  getImageUrl,
  getQualityParameter,
  isTimeoutError,
  normalizeImageUrl,
  originalSatisfiesRequest,
  parseInteger,
} from "../functions/index.js";
import { CREDENTIALS_URL_ERROR, INVALID_URL_ERROR, PRIVATE_HOST_ERROR } from "../util/validate.js";
import { BASE_HEADERS } from "../util/headers.js";

test("Sharp timeout messages are classified as timeouts", () => {
  assert.equal(isTimeoutError(new Error("VipsJpeg: timeout")), true);
  assert.equal(isTimeoutError(new Error("The operation timed out")), true);
  assert.equal(isTimeoutError(new Error("The operation time out")), true);
  assert.equal(isTimeoutError(new DOMException("The operation was aborted", "AbortError")), true);
  assert.equal(isTimeoutError(new Error("invalid image data")), false);
});

test("GET without url returns the service banner", async () => {
  const response = await handler({ httpMethod: "GET", queryStringParameters: {} });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, "bandwidth-hero-proxy");
  assert.equal(response.headers["cache-control"], "public, max-age=300");
});

test("POST is rejected with 405", async () => {
  const response = await handler({ httpMethod: "POST", queryStringParameters: {} });
  assert.equal(response.statusCode, 405);
  assert.equal(response.headers.allow, "GET, OPTIONS");
});

test("OPTIONS returns 204", async () => {
  const response = await handler({ httpMethod: "OPTIONS", queryStringParameters: {} });
  assert.equal(response.statusCode, 204);
});

test("all image-endpoint response paths use the same Netlify cache selector", async () => {
  const responses = [
    ["handshake", await handler({ httpMethod: "GET", queryStringParameters: {} })],
    ["method rejection", await handler({ httpMethod: "POST", queryStringParameters: {} })],
    ["preflight", await handler({ httpMethod: "OPTIONS", queryStringParameters: {} })],
    ["invalid URL", await handler({ httpMethod: "GET", queryStringParameters: { url: "ftp://example.com/image.png" } })],
    ["private host", await handler({ httpMethod: "GET", queryStringParameters: { url: "http://127.0.0.1/image.png" } })],
    ["credential URL", await handler({ httpMethod: "GET", queryStringParameters: { url: "https://user:pass@8.8.8.8/image.png" } })],
  ];

  for (const [kind, response] of responses) {
    assert.equal(response.headers["netlify-vary"], "query", `${kind} response`);
  }
});

test("non-HTTP URLs are rejected with 400", async () => {
  for (const url of ["ftp://example.com/a.png", "example.com/a.png", "http://"]) {
    const response = await handler({ httpMethod: "GET", queryStringParameters: { url } });
    assert.equal(response.statusCode, 400, url);
    assert.equal(response.body, INVALID_URL_ERROR, url);
  }
});

test("private hosts are rejected with 403 (not 400) before any fetch", async () => {
  for (const url of [
    "http://127.0.0.1/a.png",
    "http://10.0.0.8/a.png",
    "http://192.168.1.1/a.png",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost/a.png",
    "http://img.localhost/a.png",
    "http://a.b.localhost./a.png",
    "http://[::1]/a.png",
    "http://[::ffff:10.0.0.1]/a.png",
  ]) {
    const response = await handler({ httpMethod: "GET", queryStringParameters: { url } });
    assert.equal(response.statusCode, 403, url);
    assert.equal(response.body, PRIVATE_HOST_ERROR, url);
  }
});

// Credentials are refused before any DNS or socket work: a `user:pass@` URL
// would be sent upstream as an Authorization header and stored in the public
// CDN cache key.
test("URLs with credentials are rejected with 400 before any fetch", async () => {
  for (const url of [
    "http://alice:s3cret@8.8.8.8/a.png",
    "https://alice@1.1.1.1/a.png",
    "http://:pw@8.8.8.8/a.png",
  ]) {
    const response = await handler({ httpMethod: "GET", queryStringParameters: { url } });
    assert.equal(response.statusCode, 400, url);
    assert.equal(response.body, CREDENTIALS_URL_ERROR, url);
    assert.equal(response.headers["cache-control"], "private, no-store", url);
  }
});

test("every response carries the shared BASE_HEADERS", async () => {
  const response = await handler({ httpMethod: "GET", queryStringParameters: {} });
  for (const [name, value] of Object.entries(BASE_HEADERS)) {
    assert.equal(response.headers[name], value, `missing ${name}`);
  }
});

test("integer query parsing rejects partial numbers and clamps valid integers", () => {
  assert.equal(parseInteger("20px", 60, 1, 100), 60);
  assert.equal(parseInteger("1e2", 60, 1, 100), 60);
  assert.equal(parseInteger(" 20 ", 60, 1, 100), 20);
  assert.equal(parseInteger("0", 60, 1, 100), 1);
  assert.equal(parseInteger("-5", 60, 1, 100), 1);
  assert.equal(parseInteger("9000", 0, 0, 8192), 8192);
  // Digit strings too long for a finite number still clamp instead of
  // being mistaken for malformed input.
  assert.equal(parseInteger("9".repeat(400), 0, 0, 8192), 8192);
  assert.equal(parseInteger(`-${"9".repeat(400)}`, 60, 1, 100), 1);
});

test("an empty quality parameter falls through to the legacy l alias", () => {
  assert.equal(getQualityParameter({ quality: "", l: "5" }), "5");
  assert.equal(parseInteger(getQualityParameter({ quality: "", l: "5" }), 60, 1, 100), 5);
  // quality=0 is present: it must not fall through to l (it clamps to 1 later).
  assert.equal(getQualityParameter({ quality: "0", l: "5" }), "0");
  assert.equal(parseInteger(getQualityParameter({ quality: "0", l: "5" }), 60, 1, 100), 1);
  // A whitespace-only quality is blank, not a value: the legacy alias applies.
  assert.equal(parseInteger(getQualityParameter({ quality: " ", l: "5" }), 60, 1, 100), 5);
  assert.equal(parseInteger(getQualityParameter({ quality: "\t", l: "5" }), 60, 1, 100), 5);
  // A null value (never produced by Netlify, but a valid JS object) is absent too.
  assert.equal(parseInteger(getQualityParameter({ quality: null, l: "5" }), 60, 1, 100), 5);
  assert.equal(getQualityParameter({ quality: "40" }), "40");
  assert.equal(getQualityParameter({ l: "30" }), "30");
  assert.equal(getQualityParameter({}), undefined);
});

test("fallback quality never exceeds a low requested quality", () => {
  assert.equal(getFallbackQuality(1, true), 1);
  assert.equal(getFallbackQuality(9, true), 9);
  assert.equal(getFallbackQuality(5, false), 5);
  assert.equal(getFallbackQuality(19, false), 19);
  assert.equal(getFallbackQuality(60, true), 30);
  assert.equal(getFallbackQuality(60, false), 30);
});

// Exact lists cover explicit limits and the unrestricted ladder; property-style
// checks for ordering and bounds live in tests/compress.test.js.
test("buildFallbackWidths narrows below the requested width down to 1 px", () => {
  const all = buildFallbackWidths(0);
  assert.equal(all.length, 20);
  assert.deepEqual(buildFallbackWidths(100), [80, 64, 48, 32, 16, 8, 4, 2, 1]);
  assert.deepEqual(buildFallbackWidths(320), [240, 160, 120, 80, 64, 48, 32, 16, 8, 4, 2, 1]);
  assert.deepEqual(buildFallbackWidths(16), [8, 4, 2, 1]);
  assert.deepEqual(buildFallbackWidths(12), [8, 4, 2, 1]);
  assert.ok(all.every((width) => width > 0));
});

test("getImageUrl decodes encoded URLs once and stops at the next parameter", () => {
  const image = "https://cdn.example/a.jpg?w=400&h=300";
  assert.deepEqual(
    getImageUrl({ rawQuery: `url=${encodeURIComponent(image)}&jpeg=0&bw=1&quality=60&extra=1` }),
    { url: image },
  );
  // Parameter order does not matter.
  assert.deepEqual(
    getImageUrl({ rawQuery: `jpeg=0&url=${encodeURIComponent(image)}&quality=60` }),
    { url: image },
  );
});

test("getImageUrl rebuilds legacy unencoded URLs up to the first proxy parameter", () => {
  assert.deepEqual(
    getImageUrl({ rawQuery: "url=http://cdn.example/a.jpg?w=400&h=300&jpeg=1&l=40" }),
    { url: "http://cdn.example/a.jpg?w=400&h=300" },
  );
  // A legacy URL with only one upstream query key needs no reconstruction.
  assert.deepEqual(
    getImageUrl({ rawQuery: "url=http://cdn.example/a.jpg?w=400&bw=1" }),
    { url: "http://cdn.example/a.jpg?w=400" },
  );
});

test("getImageUrl falls back to the parsed parameter and handles absence", () => {
  assert.deepEqual(getImageUrl({ queryStringParameters: { url: "https://a.example/x.png" } }),
    { url: "https://a.example/x.png" });
  assert.deepEqual(getImageUrl({ rawQuery: "", queryStringParameters: {} }), { url: "" });
  assert.deepEqual(getImageUrl({ rawQuery: "url=&jpeg=1" }), { url: "" });
});

test("normalizeImageUrl unwraps the legacy 1.1.x.x/bmi/ carrier prefix and drops fragments", () => {
  assert.equal(normalizeImageUrl("http://1.1.1.1/bmi/https://cdn.example/a.jpg"), "https://cdn.example/a.jpg");
  assert.equal(normalizeImageUrl("http://1.1.22.33/bmi/cdn.example/a.jpg"), "http://cdn.example/a.jpg");
  assert.equal(normalizeImageUrl(" https://cdn.example/a.jpg?x=1#frag "), "https://cdn.example/a.jpg?x=1");
  assert.equal(normalizeImageUrl("not a url"), "not a url");
});

test("the original may replace WebP output only when it satisfies bw and max_width", () => {
  const color = { width: 600, channels: 3, space: "srgb" };
  assert.equal(originalSatisfiesRequest(color, { grayscale: false, maxWidth: 0 }), true);
  assert.equal(originalSatisfiesRequest(color, { grayscale: false, maxWidth: 600 }), true);
  assert.equal(originalSatisfiesRequest(color, { grayscale: false, maxWidth: 599 }), false);
  assert.equal(originalSatisfiesRequest(color, { grayscale: true, maxWidth: 0 }), false);
  assert.equal(originalSatisfiesRequest({ width: 600, channels: 1, space: "b-w" }, { grayscale: true, maxWidth: 768 }), true);
  assert.equal(originalSatisfiesRequest({ channels: 3 }, { grayscale: false, maxWidth: 768 }), false);
});

test("the original's width is the displayed width: EXIF orientation and animated frames", () => {
  const limit = { grayscale: false, maxWidth: 400 };
  // Stored 300x600 with orientation 6 displays 600 px wide, over the limit.
  assert.equal(originalSatisfiesRequest({ width: 300, height: 600, orientation: 6, channels: 3 }, limit), false);
  // Stored 600x300 with orientation 8 displays 300 px wide, within it.
  assert.equal(originalSatisfiesRequest({ width: 600, height: 300, orientation: 8, channels: 3 }, limit), true);
  // Orientations 1-4 keep the stored axes.
  assert.equal(originalSatisfiesRequest({ width: 300, height: 600, orientation: 3, channels: 3 }, limit), true);
  // Rotated multi-frame input: one frame (pageHeight), not the stacked height.
  assert.equal(
    originalSatisfiesRequest({ width: 32, height: 96, pageHeight: 32, orientation: 8, channels: 3 }, { grayscale: false, maxWidth: 40 }),
    true,
  );
});
