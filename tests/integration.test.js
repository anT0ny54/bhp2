// End-to-end handler tests against a loopback upstream. The stubbed
// resolveRemoteUrl pins every hostname to 127.0.0.1 (the real DNS/SSRF policy
// is covered by tests/address-policy.test.js), so no external network is used.
// Different hostnames (proxy.test, other.test) give different origins on the
// same loopback server, which the redirect tests rely on.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import sharp from "sharp";

import { handler, configureForTests, resetConfigForTests } from "../functions/index.js";
import { PRIVATE_HOST_ERROR, resolveAndValidateRemoteUrl } from "../util/validate.js";
import { animatedWebp, noisePng } from "./fixtures.js";

let server;
let baseUrl;
let otherOriginUrl;
let routes;

// Pins every hostname to the loopback test server (see the header comment).
const loopbackResolver = async (url) => ({
  valid: true,
  url,
  addresses: [{ address: "127.0.0.1", family: 4 }],
});

// Settings every test starts from. Only the values the suite must change are
// listed; everything else is the production default. Tests that change a
// setting call restoreBaseConfig() instead of re-typing production limits, so
// a changed default in functions/index.js cannot silently drift from the tests.
const BASE_TEST_CONFIG = Object.freeze({
  fetchTimeoutMs: 2_000,
  resolveRemoteUrl: loopbackResolver,
});
function restoreBaseConfig() {
  resetConfigForTests();
  configureForTests(BASE_TEST_CONFIG);
}

before(async () => {
  routes = new Map();
  server = http.createServer((req, res) => {
    const route = routes.get(req.url);
    if (!route) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    route(res, req);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  baseUrl = `http://proxy.test:${port}`;
  otherOriginUrl = `http://other.test:${port}`;

  restoreBaseConfig();
});

after(async () => {
  resetConfigForTests();
  server.close();
});

function event(url, extraQuery = {}, headers = {}) {
  return { httpMethod: "GET", queryStringParameters: { url, ...extraQuery }, headers };
}

function serve(path, body, contentType = "image/png") {
  routes.set(path, (res) => {
    res.writeHead(200, { "content-type": contentType });
    res.end(body);
  });
}

// Already-small JPEG of noise: re-encoding it as WebP q60 is larger.
function tinyJpeg() {
  return sharp(crypto.randomBytes(160 * 120 * 3), { raw: { width: 160, height: 120, channels: 3 } })
    .jpeg({ quality: 2 })
    .toBuffer();
}

// Three distinct frames joined with Sharp's animated-input API.
async function threeFrameWebp() {
  const animated = await animatedWebp(32, 32, ["red", "lime", "blue"]);
  const metadata = await sharp(animated, { animated: true }).metadata();
  assert.equal(metadata.pages, 3, 'threeFrameWebp fixture must contain three frames');
  return animated;
}

test("jpeg=1 flattens transparency onto white, not black", async () => {
  const transparent = await sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  }).png().toBuffer();
  serve("/alpha.png", transparent);

  const response = await handler(event(`${baseUrl}/alpha.png`, { jpeg: "1" }));
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["content-type"], "image/jpeg");
  const { data, info } = await sharp(Buffer.from(response.body, "base64"))
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 3);
  assert.deepEqual([...data.slice(0, 3)], [255, 255, 255]);
});

test("animated sources pass through untouched on jpeg=1 regardless of Content-Type", async () => {
  const animated = await threeFrameWebp();

  // Served with an ordinary image/png Content-Type, exactly like an APNG from
  // a CDN — the old image/(gif|webp|tiff) filter would have flattened this.
  serve("/anim.png", animated, "image/png");

  const response = await handler(event(`${baseUrl}/anim.png`, { jpeg: "1" }));
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(Buffer.from(response.body, "base64").equals(animated), true);
  assert.equal(response.headers["x-bh-compressed-size"], String(animated.length));
});

test("quality=0 is honored (clamps to 1, not the default 60)", async () => {
  const input = await noisePng(400, 300);
  serve("/photo.png", input);

  const q0 = await handler(event(`${baseUrl}/photo.png`, { quality: "0" }));
  const q60 = await handler(event(`${baseUrl}/photo.png`));
  assert.equal(q0.statusCode, 200, q0.body);
  assert.equal(q60.statusCode, 200, q60.body);
  assert.ok(
    Number(q0.headers["x-bh-compressed-size"]) <
      Number(q60.headers["x-bh-compressed-size"]) / 2,
    `q0=${q0.headers["x-bh-compressed-size"]} q60=${q60.headers["x-bh-compressed-size"]}`,
  );
});

test("redirects to unsupported schemes return 502", async () => {
  for (const [index, location] of [
    "ftp://example.com/image.png",
    "file:///etc/passwd",
    "mailto:ops@example.com",
  ].entries()) {
    routes.set(`/bad-redirect-${index}.png`, (res) => {
      res.writeHead(302, { location });
      res.end();
    });

    const response = await handler(event(`${baseUrl}/bad-redirect-${index}.png`));
    assert.equal(response.statusCode, 502, `location=${location}: ${response.body}`);
    assert.match(response.body, /invalid redirect location/i, `location=${location}`);
  }
});

test("a redirect that adds credentials is a 502 and its target is never requested", async () => {
  let targetRequested = false;
  routes.set("/to-credentialed.png", (res) => {
    res.writeHead(302, { location: `${otherOriginUrl.replace("http://", "http://bob:hunter2@")}/secret.png` });
    res.end();
  });
  routes.set("/secret.png", (res) => {
    targetRequested = true;
    res.writeHead(200, { "content-type": "image/png" });
    res.end();
  });
  const response = await handler(event(`${baseUrl}/to-credentialed.png`));
  assert.equal(response.statusCode, 502, response.body);
  assert.match(response.body, /invalid redirect location/i);
  assert.equal(targetRequested, false, "a credentialed redirect target must not be fetched");
});

test("standard redirect statuses without Location are reported as upstream gateway failures", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    routes.set(`/redirect-without-location-${status}.png`, (res) => {
      res.writeHead(status, { "content-type": "text/plain" });
      res.end();
    });
    const response = await handler(event(`${baseUrl}/redirect-without-location-${status}.png`));
    assert.equal(response.statusCode, 502, `status=${status}: ${response.body}`);
    assert.match(response.body, /redirect.*location/i);
  }

  routes.set("/redirect-empty-location.png", (res) => {
    res.writeHead(301, { location: "" });
    res.end();
  });
  const emptyLocation = await handler(event(`${baseUrl}/redirect-empty-location.png`));
  assert.equal(emptyLocation.statusCode, 502, emptyLocation.body);
  assert.match(emptyLocation.body, /redirect.*location/i);
});

test("non-redirect 3xx statuses do not follow a Location header", async () => {
  let followedLocation = false;
  routes.set("/must-not-follow-3xx-location.png", (res) => {
    followedLocation = true;
    res.writeHead(200, { "content-type": "image/png" });
    res.end();
  });

  for (const status of [300, 304]) {
    routes.set(`/non-redirect-${status}.png`, (res) => {
      res.writeHead(status, { location: "/must-not-follow-3xx-location.png" });
      res.end();
    });
    const response = await handler(event(`${baseUrl}/non-redirect-${status}.png`));
    assert.equal(response.statusCode, 502, `status=${status}: ${response.body}`);
    assert.match(response.body, new RegExp(`upstream image request failed with status ${status}`, "i"));
  }

  assert.equal(followedLocation, false, "non-redirect 3xx Location must not be requested");
});

test("upstream stalls surface as 504, not 500", async () => {
  configureForTests({ fetchTimeoutMs: 300 });
  try {
    routes.set("/stall.png", () => {}); // never responds
    const response = await handler(event(`${baseUrl}/stall.png`));
    assert.equal(response.statusCode, 504);
  } finally {
    restoreBaseConfig();
  }
});

test("a resolver that finishes after the shared deadline cannot start an upstream request", async () => {
  let upstreamStarted = false;
  routes.set("/late-dns.png", (res) => {
    upstreamStarted = true;
    res.writeHead(200, { "content-type": "image/png" });
    res.end(Buffer.from("not reached"));
  });
  configureForTests({
    fetchTimeoutMs: 40,
    resolveRemoteUrl: async (url) => {
      // Simulate a resolver that cannot be cancelled and returns after the
      // shared deadline. requestPinned() must still refuse to open a socket.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return loopbackResolver(url);
    },
  });
  try {
    const response = await handler(event(`${baseUrl}/late-dns.png`));
    assert.equal(response.statusCode, 504, response.body);
    assert.equal(upstreamStarted, false, "no upstream connection may start after the deadline");
  } finally {
    restoreBaseConfig();
  }
});

test("handler starts the fallback budget with the same monotonic clock", async () => {
  serve("/budget.png", await noisePng(40, 30));
  configureForTests({ maxOutputBytes: 1, requestBudgetMs: 0 });
  const originalDateNow = Date.now;

  try {
    // If handler() starts its deadline with Date.now() while compressImage()
    // checks it with performance.now(), this future wall clock makes the
    // mismatched deadline effectively unreachable and the request ends as 413.
    Date.now = () => 4_102_444_800_000;
    const response = await handler(event(`${baseUrl}/budget.png`));
    assert.equal(response.statusCode, 504, response.body);
  } finally {
    Date.now = originalDateNow;
    restoreBaseConfig();
  }
});

test("web requests return webp with telemetry headers", async () => {
  const input = await noisePng(120, 90);
  serve("/plain.png", input);

  const response = await handler(event(`${baseUrl}/plain.png`, { quality: "80" }));
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["content-type"], "image/webp");
  assert.equal(response.headers["x-bh-original-size"], String(input.length));
  assert.ok(Number(response.headers["x-bh-bytes-saved"]) >= 0);
});

test("a body that stalls mid-download surfaces as 504 via the socket timer", async () => {
  // Deadline far away, socket inactivity timer short: only the socket timer
  // can end this request. It used to be reported as 502 ECONNRESET.
  configureForTests({ fetchTimeoutMs: 3_000, socketTimeoutMs: 200 });
  try {
    routes.set("/drip.png", (res) => {
      res.writeHead(200, { "content-type": "image/png" });
      res.write(Buffer.alloc(16));
    });
    const started = Date.now();
    const response = await handler(event(`${baseUrl}/drip.png`));
    assert.equal(response.statusCode, 504, response.body);
    assert.ok(Date.now() - started < 2_000, "the socket timer, not the deadline, must end it");
  } finally {
    restoreBaseConfig();
  }
});

test("incomplete TCP connects and TLS handshakes are ended by the connection watchdog", async () => {
  // ClientRequest.setTimeout() starts only after connection. Simulate both
  // phases explicitly: HTTP never emits `connect`; HTTPS reaches TCP connect
  // but never emits `secureConnect`. Each must hit the separate watchdog.
  configureForTests({ fetchTimeoutMs: 3_000, socketTimeoutMs: 200 });
  try {
    for (const { protocol, transport, completeTcpConnect } of [
      { protocol: "http", transport: http, completeTcpConnect: () => {} },
      {
        protocol: "https",
        transport: https,
        completeTcpConnect: (socket) => {
          socket.connecting = false;
          socket.emit("connect");
        },
      },
    ]) {
      const socket = new EventEmitter();
      socket.connecting = true;
      let destroyedWith;
      const originalRequest = transport.request;
      transport.request = () => {
        const request = new EventEmitter();
        request.setTimeout = () => request;
        request.end = () => {
          request.emit("socket", socket);
          completeTcpConnect(socket);
        };
        request.destroy = (error) => {
          destroyedWith = error;
          queueMicrotask(() => request.emit("error", error));
          return request;
        };
        return request;
      };
      try {
        const started = Date.now();
        const response = await handler(event(
          `${protocol}://proxy.test:${protocol === "https" ? 443 : 80}/connect-stalled.png`,
        ));
        assert.equal(response.statusCode, 504, response.body);
        assert.ok(
          Date.now() - started < 2_000,
          `the ${protocol} connection watchdog, not the 3 s deadline, must fire`,
        );
        assert.equal(
          socket.connecting,
          protocol !== "https",
          "the simulated socket must stall in its intended phase",
        );
        assert.equal(destroyedWith?.name, "TimeoutError", "the watchdog must destroy the upstream request");
        assert.match(destroyedWith?.message || "", /connection timed out/i);
      } finally {
        transport.request = originalRequest;
      }
    }
  } finally {
    restoreBaseConfig();
  }
});

test("the connection watchdog clears after HTTP connect and TLS secureConnect", async () => {
  // A connection watchdog must not become a response-header timeout. Disable
  // the separate inactivity timer in these mocked requests, establish the
  // relevant protocol-ready event, then delay the response beyond the
  // connection threshold. The real Sharp path should still complete normally.
  const input = await noisePng(32, 24);
  configureForTests({ fetchTimeoutMs: 1_000, socketTimeoutMs: 50 });
  try {
    for (const { protocol, transport, ready } of [
      { protocol: "http", transport: http, ready: (socket) => socket.emit("connect") },
      {
        protocol: "https",
        transport: https,
        ready: (socket) => {
          socket.emit("connect");
          setTimeout(() => socket.emit("secureConnect"), 20);
        },
      },
    ]) {
      const originalRequest = transport.request;
      let destroyedWith;
      transport.request = () => {
        const request = new EventEmitter();
        request.setTimeout = () => request; // keep inactivity separate from the connection watchdog
        request.destroy = (error) => {
          destroyedWith = error;
          queueMicrotask(() => request.emit("error", error));
          return request;
        };
        request.end = () => {
          const socket = new EventEmitter();
          socket.connecting = true;
          request.emit("socket", socket);
          socket.connecting = false;
          ready(socket);

          setTimeout(() => {
            const response = new EventEmitter();
            response.statusCode = 200;
            response.headers = { "content-type": "image/png" };
            response.destroy = () => response.emit("close");
            response[Symbol.asyncIterator] = async function* () {
              yield input;
              response.emit("close");
            };
            request.emit("response", response);
          }, 120); // deliberately longer than the 50 ms connection threshold
        };
        return request;
      };

      try {
        const response = await handler(event(
          `${protocol}://proxy.test:${protocol === "https" ? 443 : 80}/ready.png`,
        ));
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.headers["content-type"], "image/webp");
        assert.equal(destroyedWith, undefined, `${protocol} request must not be destroyed after readiness`);
      } finally {
        transport.request = originalRequest;
      }
    }
  } finally {
    restoreBaseConfig();
  }
});

test("jpeg=true selects JPEG like jpeg=1; anything else stays WebP", async () => {
  serve("/flags.png", await noisePng(64, 48));
  for (const [jpeg, type] of [["true", "image/jpeg"], ["1", "image/jpeg"], ["0", "image/webp"], [undefined, "image/webp"]]) {
    const query = jpeg === undefined ? {} : { jpeg };
    const response = await handler(event(`${baseUrl}/flags.png`, query));
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["content-type"], type, `jpeg=${jpeg}`);
  }
});

test("legacy unencoded URLs keep their own query string and vary on the full query", async () => {
  let requested = "";
  routes.set("/legacy.png?w=1&h=2", (res, req) => {
    requested = req.url;
    res.writeHead(200, { "content-type": "image/png" });
    res.end(input);
  });
  const input = await noisePng(40, 30);
  const response = await handler({
    httpMethod: "GET",
    // What Netlify delivers for ?url=http://.../legacy.png?w=1&h=2&jpeg=0&quality=50
    rawQuery: `url=${baseUrl}/legacy.png?w=1&h=2&jpeg=0&quality=50`,
    queryStringParameters: { url: `${baseUrl}/legacy.png?w=1`, h: "2", jpeg: "0", quality: "50" },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(requested, "/legacy.png?w=1&h=2");
  assert.equal(response.headers["netlify-vary"], "query");
  assert.equal(response.headers.vary, "Referer, DNT");
});

test("encoded URLs (Bandwidth Guardian) are decoded once from the raw query", async () => {
  serve("/enc.png?a=1&b=2", await noisePng(40, 30));
  const imageUrl = `${baseUrl}/enc.png?a=1&b=2`;
  const response = await handler({
    httpMethod: "GET",
    rawQuery: `url=${encodeURIComponent(imageUrl)}&jpeg=0&bw=1&quality=40&max_width=768`,
    queryStringParameters: { url: imageUrl, jpeg: "0", bw: "1", quality: "40", max_width: "768" },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["content-type"], "image/webp");
  assert.equal(response.headers["netlify-vary"], "query");
  assert.equal(response.headers.vary, "Referer, DNT");
});

test("upstream gets fixed Accept/User-Agent/Accept-Language and never the client's Cookie", async () => {
  let seen;
  routes.set("/headers.png", (res, req) => {
    seen = req.headers;
    res.writeHead(200, { "content-type": "image/png" });
    res.end(input);
  });
  const input = await noisePng(20, 20);
  const response = await handler(event(`${baseUrl}/headers.png`, {}, {
    Accept: "image/jxl,*/*",
    "User-Agent": "Mozilla/5.0 (Linux; Android 14) Mobile ClientSpecific/1.0",
    "Accept-Language": "id-ID,id;q=0.9",
    Cookie: "session=proxy-origin-secret",
    Referer: "https://news.example/",
    DNT: "1",
  }));
  assert.equal(response.statusCode, 200, response.body);
  assert.doesNotMatch(seen.accept, /jxl/);
  assert.match(seen.accept, /^image\/webp/);
  assert.equal(seen.cookie, undefined);
  assert.doesNotMatch(seen["user-agent"], /ClientSpecific/);
  assert.equal(seen["accept-language"], "en-US,en;q=0.9");
  assert.equal(seen.referer, "https://news.example/");
  assert.equal(seen.dnt, "1");
  assert.equal(response.headers.vary, "Referer, DNT");
  assert.equal(response.headers["netlify-vary"], "query");
  // Accept, User-Agent and Accept-Language are fixed. Referer and DNT are
  // forwarded and included in Vary so caches isolate those client-specific
  // response variants (see docs/backend-contract.md).
  assert.match(response.headers["cache-control"], /^public,/);
});

test("Referer is kept on same-origin redirects and stripped on cross-origin ones", async () => {
  const input = await noisePng(20, 20);
  const seen = {};
  routes.set("/hop-same.png", (res) => { res.writeHead(302, { location: "/hop-final-same.png" }); res.end(); });
  routes.set("/hop-cross.png", (res) => { res.writeHead(302, { location: `${otherOriginUrl}/hop-final-cross.png` }); res.end(); });
  for (const name of ["same", "cross"]) {
    routes.set(`/hop-final-${name}.png`, (res, req) => {
      seen[name] = req.headers.referer;
      res.writeHead(200, { "content-type": "image/png" });
      res.end(input);
    });
  }
  const headers = { referer: "https://news.example/" };
  assert.equal((await handler(event(`${baseUrl}/hop-same.png`, {}, headers))).statusCode, 200);
  assert.equal((await handler(event(`${baseUrl}/hop-cross.png`, {}, headers))).statusCode, 200);
  assert.equal(seen.same, "https://news.example/");
  assert.equal(seen.cross, undefined);
});

test("more than 5 redirects return 508", async () => {
  for (let i = 0; i < 7; i += 1) {
    routes.set(`/loop-${i}.png`, (res) => { res.writeHead(302, { location: `/loop-${i + 1}.png` }); res.end(); });
  }
  const response = await handler(event(`${baseUrl}/loop-0.png`));
  assert.equal(response.statusCode, 508, response.body);

  // The sixth redirect response is over the limit even without a Location
  // header, so it is still 508 rather than the missing-Location 502.
  for (let i = 0; i < 5; i += 1) {
    routes.set(`/bare-loop-${i}.png`, (res) => { res.writeHead(302, { location: `/bare-loop-${i + 1}.png` }); res.end(); });
  }
  routes.set("/bare-loop-5.png", (res) => { res.writeHead(302); res.end(); });
  const bare = await handler(event(`${baseUrl}/bare-loop-0.png`));
  assert.equal(bare.statusCode, 508, bare.body);
});

test("WebP never-enlarge returns browser-safe originals with their detected type", async () => {
  const jpeg = await tinyJpeg();
  // Wrong upstream Content-Type on purpose: the detected type must win.
  serve("/small.jpg", jpeg, "image/png");
  const response = await handler(event(`${baseUrl}/small.jpg`));
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["content-type"], "image/jpeg");
  assert.equal(response.headers["netlify-vary"], "query");
  assert.equal(response.headers.vary, "Referer, DNT");
  assert.equal(Buffer.from(response.body, "base64").equals(jpeg), true);
});

test("non-browser formats are always served as WebP, even when larger", async () => {
  const tiff = await sharp(crypto.randomBytes(160 * 120 * 3), { raw: { width: 160, height: 120, channels: 3 } })
    .tiff({ compression: "jpeg", quality: 2 })
    .toBuffer();
  serve("/small.tiff", tiff, "image/tiff");
  const response = await handler(event(`${baseUrl}/small.tiff`));
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["content-type"], "image/webp");
});

test("source above the input size limit returns 413", async () => {
  configureForTests({ maxImageBytes: 1_000 });
  try {
    serve("/huge.png", await noisePng(200, 200));
    const response = await handler(event(`${baseUrl}/huge.png`));
    assert.equal(response.statusCode, 413, response.body);
  } finally {
    restoreBaseConfig();
  }
});

test("source above the 6 MP decode limit returns 413, not 500; exactly 6 MP is accepted", async () => {
  // Solid colour: a few KB on the wire, 7.5 MP once decoded.
  const solid = (width, height) => sharp({
    create: { width, height, channels: 3, background: "#808080" },
  }).png().toBuffer();
  serve("/too-many-pixels.png", await solid(3000, 2500));
  const over = await handler(event(`${baseUrl}/too-many-pixels.png`));
  assert.equal(over.statusCode, 413, over.body);
  assert.match(over.body, /6 MP/);
  assert.equal(over.headers["cache-control"], "private, no-store");

  serve("/at-the-limit.png", await solid(3000, 2000));
  const at = await handler(event(`${baseUrl}/at-the-limit.png`));
  assert.equal(at.statusCode, 200, at.body);
});

test("the decode limit counts every frame of an animated source", async () => {
  // Two 3.2 MP frames (6.4 MP in total). Frames differ, otherwise the encoder
  // merges them into one. Each frame alone is under the limit; the stack is not.
  const animated = await animatedWebp(2000, 1600, ["#282828", "#c8c8c8"]);
  assert.equal((await sharp(animated, { animated: true }).metadata()).pages, 2, "fixture must be multi-frame");
  serve("/anim-big.webp", animated, "image/webp");
  const response = await handler(event(`${baseUrl}/anim-big.webp`));
  assert.equal(response.statusCode, 413, response.body);
});

test("animated jpeg=1 passthrough enforces the aggregate 6 MP limit", async () => {
  // Each frame is 3.2 MP, but the two-frame stack is 6.4 MP. The passthrough
  // returns before a decode, so the metadata probe must enforce this limit.
  const animated = await animatedWebp(2000, 1600, ["#282828", "#c8c8c8"]);
  const metadata = await sharp(animated, { animated: true }).metadata();
  assert.equal(metadata.pages, 2, "fixture must be multi-frame");
  assert.ok(metadata.width * metadata.height > 6_000_000, "fixture must exceed the aggregate pixel limit");
  serve("/anim-big-jpeg.webp", animated, "image/webp");

  const response = await handler(event(`${baseUrl}/anim-big-jpeg.webp`, { jpeg: "1" }));
  assert.equal(response.statusCode, 413, response.body);
  assert.match(response.body, /6 MP/);
});

test("never-enlarge keeps WebP when bw=1 or max_width needs a smaller, grayscale image", async () => {
  const jpeg = await tinyJpeg(); // 160x120 colour, WebP re-encode is larger
  serve("/small-color.jpg", jpeg, "image/jpeg");
  const plain = await handler(event(`${baseUrl}/small-color.jpg`));
  assert.equal(plain.headers["content-type"], "image/jpeg", "control: original is returned");
  const bw = await handler(event(`${baseUrl}/small-color.jpg`, { bw: "1" }));
  assert.equal(bw.statusCode, 200, bw.body);
  assert.equal(bw.headers["content-type"], "image/webp", "bw=1 must not return the colour original");
  const narrow = await handler(event(`${baseUrl}/small-color.jpg`, { max_width: "100" }));
  assert.equal(narrow.headers["content-type"], "image/webp", "max_width below the source width must not return the original");
  assert.ok((await sharp(Buffer.from(narrow.body, "base64")).metadata()).width <= 100);
});

test("never-enlarge judges max_width by the displayed (EXIF-rotated) width", async () => {
  // Stored 120x160 with orientation 6 displays as 160x120. The stored width
  // (120) is within max_width=140, the displayed width (160) is not.
  const rotated = await sharp(crypto.randomBytes(120 * 160 * 3), { raw: { width: 120, height: 160, channels: 3 } })
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 2 })
    .toBuffer();
  serve("/rotated.jpg", rotated, "image/jpeg");
  const control = await handler(event(`${baseUrl}/rotated.jpg`));
  assert.equal(control.headers["content-type"], "image/jpeg", "control: original is returned");
  const limited = await handler(event(`${baseUrl}/rotated.jpg`, { max_width: "140" }));
  assert.equal(limited.statusCode, 200, limited.body);
  assert.equal(limited.headers["content-type"], "image/webp", "the oversized original must not be returned");
  assert.ok((await sharp(Buffer.from(limited.body, "base64")).metadata()).width <= 140);
});

test("a redirect into a private or local address is rejected with 403", async () => {
  // Only the first hop (*.test) is pinned to the loopback server. Every later
  // hop goes through the REAL resolver and address policy; the targets below
  // are literals, so no DNS or network access happens.
  configureForTests({
    resolveRemoteUrl: (url, options) => new URL(url).hostname.endsWith(".test")
      ? loopbackResolver(url)
      : resolveAndValidateRemoteUrl(url, options),
  });
  try {
    const targets = [
      "http://169.254.169.254/latest/meta-data/",
      "http://[::ffff:a9fe:a9fe]/",
      "http://localhost/x.png",
      "http://127.0.0.1:1/x.png",
      "http://10.0.0.5/x.png",
    ];
    for (const [index, location] of targets.entries()) {
      routes.set(`/to-private-${index}.png`, (res) => {
        res.writeHead(302, { location });
        res.end();
      });
      const response = await handler(event(`${baseUrl}/to-private-${index}.png`));
      assert.equal(response.statusCode, 403, `${location}: ${response.body}`);
      assert.equal(response.body, PRIVATE_HOST_ERROR, location);
      assert.equal(response.headers["cache-control"], "private, no-store", location);
    }
  } finally {
    restoreBaseConfig();
  }
});

test("a redirect hostname resolved to a private address is rejected on the later hop", async () => {
  let privateHostChecked = false;
  routes.set("/to-private-host.png", (res) => {
    res.writeHead(302, { location: "http://private-target.test/secret.png" });
    res.end();
  });
  configureForTests({
    resolveRemoteUrl: async (url, options) => {
      if (new URL(url).hostname === "private-target.test") {
        privateHostChecked = true;
        return { valid: false, error: PRIVATE_HOST_ERROR, statusCode: 403 };
      }
      return loopbackResolver(url, options);
    },
  });
  try {
    const response = await handler(event(`${baseUrl}/to-private-host.png`));
    assert.equal(privateHostChecked, true, "the redirect target must be resolved and checked");
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.body, PRIVATE_HOST_ERROR);
    assert.equal(response.headers["cache-control"], "private, no-store");
  } finally {
    restoreBaseConfig();
  }
});

test("every x-* telemetry header is exposed to cross-origin readers", async () => {
  serve("/expose.png", await noisePng(60, 40));
  const response = await handler(event(`${baseUrl}/expose.png`));
  assert.equal(response.statusCode, 200, response.body);
  const exposed = response.headers["access-control-expose-headers"]
    .split(",")
    .map((name) => name.trim().toLowerCase());
  const telemetry = Object.keys(response.headers).filter((name) => name.startsWith("x-") && name !== "x-frame-options" && name !== "x-content-type-options");
  assert.ok(telemetry.length >= 10, `expected the telemetry set, got ${telemetry}`);
  // Without Access-Control-Expose-Headers a cross-origin caller cannot read them.
  for (const name of telemetry) assert.ok(exposed.includes(name), `${name} is not exposed`);
  // And the list must not name headers that are never sent.
  for (const name of exposed) assert.ok(name in response.headers, `${name} is exposed but not sent`);
});

// binary/octet-stream is S3's historical default label for objects stored
// without a Content-Type; browsers display such images, so it must behave
// exactly like application/octet-stream (including a parameter and mixed case).
test("generic octet-stream image bodies (application/ and binary/) are detected from their bytes", async () => {
  const input = await noisePng(60, 40);
  for (const [index, contentType] of [
    "application/octet-stream",
    "binary/octet-stream",
    "Binary/Octet-Stream; charset=binary",
  ].entries()) {
    serve(`/generic-binary-${index}.png`, input, contentType);

    const response = await handler(event(`${baseUrl}/generic-binary-${index}.png`));
    assert.equal(response.statusCode, 200, `${contentType}: ${response.body}`);
    assert.match(response.headers["content-type"], /^image\//, contentType);
    assert.equal(response.headers["x-bh-original-size"], String(input.length), contentType);
  }
});

test("a non-image upstream Content-Type is rejected with 415", async () => {
  serve("/page.png", "<p>not an image</p>", "text/html");
  const response = await handler(event(`${baseUrl}/page.png`));
  assert.equal(response.statusCode, 415, response.body);
  assert.match(response.body, /non-image response \(text\/html\)/);
  assert.equal(response.headers["cache-control"], "private, no-store");
});

test("a refused upstream connection is a 502 that names the error code", async () => {
  // Reserve a loopback port, then close it so nothing is listening there.
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const response = await handler(event(`http://proxy.test:${port}/refused.png`));
  assert.equal(response.statusCode, 502, response.body);
  assert.equal(response.body, "Upstream connection failed [ECONNREFUSED].");
});

test("a malformed upstream redirect Location is a 502", async () => {
  routes.set("/malformed-location.png", (res) => {
    res.writeHead(302, { location: "http://[bad" });
    res.end();
  });
  const response = await handler(event(`${baseUrl}/malformed-location.png`));
  assert.equal(response.statusCode, 502, response.body);
  assert.equal(response.body, "Upstream sent an invalid redirect location.");
});

test("a streamed body over the input limit is cut off with 413 without Content-Length", async () => {
  configureForTests({ maxImageBytes: 1_000 });
  try {
    // No Content-Length, so the early size check cannot fire: the limit must
    // be enforced while the chunks are read.
    routes.set("/streamed-huge.png", (res) => {
      res.writeHead(200, { "content-type": "image/png" });
      res.write(Buffer.alloc(800));
      res.end(Buffer.alloc(800));
    });
    const response = await handler(event(`${baseUrl}/streamed-huge.png`));
    assert.equal(response.statusCode, 413, response.body);
    assert.equal(response.body, "The source image is too large.");
  } finally {
    restoreBaseConfig();
  }
});

test("an animated original above the response target is refused with 413, not returned", async () => {
  const animated = await threeFrameWebp();
  serve("/anim-over-target.webp", animated, "image/webp");
  configureForTests({ maxOutputBytes: animated.length - 1 });
  try {
    const response = await handler(event(`${baseUrl}/anim-over-target.webp`, { jpeg: "1" }));
    assert.equal(response.statusCode, 413, response.body);
    assert.match(response.body, /too large to return unmodified/);
  } finally {
    restoreBaseConfig();
  }
});

test("an upstream Content-Encoding other than identity is a 502, not a decode 500", async () => {
  const png = await noisePng(40, 30);
  routes.set("/gzipped.png", (res) => {
    res.writeHead(200, { "content-type": "image/png", "content-encoding": "gzip" });
    res.end(zlib.gzipSync(png));
  });
  const response = await handler(event(`${baseUrl}/gzipped.png`));
  assert.equal(response.statusCode, 502, response.body);
  assert.equal(response.body, "Upstream sent an unsupported content encoding (gzip).");
});

test("an empty upstream body (204) is a 502, not a decode 500", async () => {
  routes.set("/no-content.png", (res) => {
    res.writeHead(204);
    res.end();
  });
  const response = await handler(event(`${baseUrl}/no-content.png`));
  assert.equal(response.statusCode, 502, response.body);
  assert.equal(response.body, "Upstream returned an empty response.");
});
