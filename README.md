# ⚡ Bandwidth Hero Server (bhp2)

A lightweight, serverless image-compression proxy for Bandwidth Hero-compatible
browser extensions (e.g. Bandwidth Guardian).

The service fetches remote images, converts them to WebP or JPEG using Sharp,
optionally applies grayscale conversion and maximum-width resizing, and
delivers optimized versions to dramatically reduce bandwidth usage and speed up
page loads. It ships with a mobile-friendly diagnostics page (`index.html` +
`site.js` + `site.css`) and a JSON health endpoint (`/api/health`).

🖥️ **Live demo:** [Bandwidth Hero](https://bhserv.netlify.app/)

📋 **Changelog:** [CHANGELOG.md](CHANGELOG.md) ·
**API contract:** [docs/backend-contract.md](docs/backend-contract.md)

The current release is **2.2.30** (see the
[changelog](CHANGELOG.md) for the latest modification log). The latest
full-source review (2026-12-16) read all 34 project files and found no dead
code, configuration conflict or reproducible defect, so no code changed. The
full `yarn run check` gate passed against the pinned Sharp 0.35.6 on Linux x64
(119 tests: 63 fast, 56 integration). The verification limits are recorded in
the changelog.

---

## ✨ Features (verified against the code)

- **WebP output by default** (best compression). Only an explicit `jpeg=1`
  or `jpeg=true` selects JPEG; Bandwidth Guardian always sends `jpeg=0`
- **JPEG output** with `jpeg=1` / `jpeg=true` (mozjpeg, progressive)
- **Grayscale conversion** with `bw=1`
- **Quality control**: `quality` (1–100, default 60; values below 1 clamp to 1, so `quality=0` ⇒ 1) plus legacy alias `l` (an empty or whitespace-only `quality=` counts as absent, so `l` applies)
- **Maximum-width resizing** (`max_width`, 0 = no limit, capped at 8192; never
  enlarges)
- **EXIF auto-orientation**; metadata is stripped from re-encoded output
- **Animated-image passthrough**: when JPEG output is requested, multi-frame
  sources (GIF/WebP/TIFF/APNG/animated AVIF/HEIF) are returned untouched. The
  6 MP input-pixel cap counts every frame and is checked from aggregate,
  vertically stacked dimensions by a metadata-only probe before this no-decode
  passthrough; Sharp's decode-time limit remains enabled as a second guard on
  decoded paths. For `jpeg=1`, the proxy
  probes accepted upstream responses whose Content-Type is
  absent, `image/*`, or a generic binary type (`application/octet-stream` or
  `binary/octet-stream`), detecting multiple frames from the bytes rather than
  trusting the MIME label. Explicit non-image
  Content-Type values are rejected with `415` before the body is read. If the
  accepted bytes exceed the 4.3 MB response target, the request fails with a
  clear `413` instead of an opaque gateway error. `bw` and `max_width` are not
  applied to this passthrough, because the bytes are returned unchanged. WebP
  output keeps animation and applies both.
- **Never-enlarge guarantee (WebP output)**: if the WebP encoding would be
  equal to or larger than the source (including an exact size tie), the original
  bytes are returned instead, but only when they are a format every Chromium
  browser displays (JPEG, PNG, GIF, WebP, AVIF) **and** already match the
  request (displayed width no wider than
  `max_width` — measured after EXIF rotation, so a portrait-stored photo that
  displays as landscape is judged by its landscape width — and already
  grayscale when `bw=1`). The media type is detected from the bytes,
  not trusted from the upstream `Content-Type`. Other formats (TIFF, HEIC,
  JPEG XL, SVG) are always served as WebP. When the original cannot be returned
  because it does not satisfy the requested format, width, or grayscale
  constraints, the WebP result is returned even if it is larger. Explicit
  `jpeg=1` requests stay JPEG even when larger.
- **Generic binary image sources**: `application/octet-stream` and
  `binary/octet-stream` (S3's historical default label for objects stored
  without a Content-Type, which browsers still display) responses are passed to
  Sharp for byte-based format detection; explicit non-image `Content-Type`
  values are still rejected with `415`.
- **Tolerant decoding**: truncated or slightly corrupt images are still
  compressed (`failOn: "none"`) instead of failing and forcing the client to
  download the full original; non-image data still fails
- **Adaptive output fallback**: to stay under Netlify's 6 MB buffered response
  limit (4.3 MB binary safety target), one lower-quality encode is tried when
  the requested quality is above its codec floor (WebP 10; JPEG 20), then
  narrower widths are chosen by a size model (size ∝ width^k, re-fitted from
  each measurement). At most 5 fallback encodes run, and none starts after
  the 20 s request budget (`504`), measured with a monotonic clock so system
  clock adjustments cannot extend or prematurely expire the fallback window.
  Fallback widths are always strictly below a requested `max_width` and continue
  down to 1 px, including when
  `max_width=0` is unrestricted; images are never enlarged. The nominal
  no-queue request duration is about 28 s (the 20 s request budget plus one final
  8 s Sharp pipeline). Sharp's timeout excludes time waiting for a libuv worker,
  so queue contention can make wall-clock duration longer. Netlify's [current
  Functions configuration documentation](https://docs.netlify.com/build/functions/configuration/) lists
  a 60 s synchronous execution limit and marks it non-configurable (see the
  [contract](docs/backend-contract.md#limits)).
- **Legacy URL support**: the image URL is read from the raw query string.
  Encoded URLs (Bandwidth Guardian) are decoded once; unencoded legacy URLs
  keep their own query string up to the first proxy parameter. All image
  responses vary on the complete query so those legacy parameters stay in the
  cache key too
- **Manual redirect handling**: follows only standard redirect statuses
  (301/302/303/307/308), bounded at 5 hops; every hop is re-resolved,
  re-validated and re-pinned; `Referer` is stripped on cross-origin hops
- **SSRF protection**: HTTP/HTTPS-only URLs; URLs with embedded credentials
  (`user:pass@host`) are refused with `400` (a redirect that adds them is a `502`),
  so secrets are never sent upstream or stored in the CDN cache key; `localhost` and every
  `*.localhost` name are rejected outright; an explicit, table-driven
  address policy covering private, loopback, link-local, CGNAT, documentation,
  benchmarking, multicast and reserved IPv4 **and** IPv6 ranges (IPv6 allows
  only global unicast `2000::/3` minus special-purpose carve-outs, except for
  more-specific allocations IANA marks globally reachable; IPv6 forms
  that embed an IPv4 address — IPv4-mapped, NAT64 and 6to4 — are judged by the
  embedded address). The exact ranges are listed in the
  [address policy](docs/backend-contract.md#address-policy). DNS is validated
  before each request and the socket is pinned to the validated addresses via
  the native `lookup` option of `node:http`/`node:https`
  (DNS-rebinding/TOCTOU protection). Public IPv6 literal URLs are supported.
- **Diagnosable failures**: connector errors return
  `502 Upstream connection failed [<code>].` instead of an opaque 500; an empty upstream body or a `Content-Encoding` other than `identity` (the request asks for `identity`) is a `502` rather than a decode `500`; an
  upstream deadline or Sharp processing timeout returns `504`; and the
  diagnostics page shows the server's error message
- **Upstream limits**: 8 s total fetch timeout (one deadline for DNS
  resolution, TCP/TLS connection establishment, all redirect hops and the
  body download; a stalled resolver is abandoned at the deadline and no request
  starts after it), plus a 5 s connection-establishment watchdog (through TCP
  `connect` or TLS `secureConnect`) and a 5 s connected-socket inactivity
  timeout (Node's `ClientRequest.setTimeout()`, reset by socket activity; both
  abort the same controller with `504`), 15 MiB input, 6 MP input pixels (all frames
  counted together for animated input; an image above it returns `413`)
- **Upstream request headers**: fixed `Accept`, `User-Agent` and
  `Accept-Language` headers (never the client's, so a CDN that negotiates or
  sniffs on them cannot put one client's variant into the shared cache), plus
  the client's `DNT` and `Referer` (for hotlink protection). **Cookies are
  never forwarded.** The image response uses `Vary: Referer, DNT` so upstream
  variants that depend on those headers remain separate in caches (see the
  [caching contract](docs/backend-contract.md#caching))
- **Serverless processing defaults**: WebP quality 60; each
  Sharp/libvips pipeline has an 8 s processing timeout. Sharp excludes time
  waiting for a libuv worker, and this is a per-pipeline limit, not a whole-
  request deadline. Sharp uses `concurrency(1)` to limit libvips threads per
  image, not total concurrent function invocations. The Sharp cache and
  Node/libuv thread-pool defaults are unchanged.
- **Current encoder options**: WebP uses `effort: 4` and `smartSubsample: true`,
  plus `mixed: true` for animated input only (`minSize` is not used: it made
  animated encodes ~3× slower for the same size); JPEG uses progressive
  encoding, `mozjpeg: true`, and `4:2:0` chroma subsampling.
- **Allow-listed upstream response headers** (`etag`, `last-modified`,
  `expires`), forwarded only when the original bytes are returned unchanged
- **CORS support** for cross-origin requests, including
  `Access-Control-Expose-Headers` for the telemetry headers so CORS-bound
  callers can read them. Every API response also sends
  `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` and
  `Permissions-Policy`. Static pages receive the same four security-header
  values from `netlify.toml`; `tests/health.test.js` checks that this static
  copy stays in parity with `util/headers.js`. Function responses set their own
  headers in the function code. The complete list is in the
  [contract](docs/backend-contract.md#cors)
- **Caching**: one consistent `Netlify-Vary: query` selector is returned by
  every `/api/index` response (handshake, image, error and preflight), so the
  cache-key rule cannot drift by response type. Successful images use a 24 h
  browser / 30 day Netlify CDN cache; image-endpoint errors remain
  `private, no-store`; `Vary: Referer, DNT` separates upstream variants that
  depend on those headers
- **Telemetry headers**: `x-bh-*` plus legacy `x-original-size`,
  `x-compressed-size`, `x-bytes-saved`
- **Cacheable handshake response** (`bandwidth-hero-proxy`, 5-minute browser cache) for requests without a `url`
- **Health check endpoint** (`/api/health`) reporting Sharp status, version,
  API level and features
- **Built-in diagnostics page** with reachability, CORS/handshake, live image
  compression, and a `Cache-Control: public` policy check; checks that could not
  run are shown as "Skipped", and the badge says "Proxy online" only when all
  checks pass. A 200 response that fails its check is reported as unexpected rather than as an HTTP status. The cache check verifies the response directive only; it does
  not claim that a Netlify edge cache served the response. To verify actual CDN
  behavior on a deployment, inspect the response's `Cache-Status` header (for
  example, `hit` versus `fwd=miss`) as described in the
  [Netlify caching documentation](https://docs.netlify.com/build/caching/caching-overview/#debug-with-cache-status).
  Handshake, compression, cache and reachability failures have distinct badge
  labels (including "Compression unavailable" when Sharp is missing). Each
  request's deadline covers the response body, so a response that stalls after its
  headers is reported as a timeout instead of leaving the run hanging. The image
  check waits up to 30 s, longer than the nominal 28 s no-queue request path,
  so it can show the server's own 504 instead of its own timeout under normal
  queue conditions. Sharp's processing timeout excludes libuv worker queue
  wait; under contention, the page's 30 s deadline can expire before the server
  returns its 504. The compression summary calculates its savings percentage
  only after the image response has passed the same telemetry validation used to declare the
  check successful.
- **Netlify Functions** deployment ready (esbuild; Sharp externalized).
  Netlify runs `node scripts/build-site.mjs`, which recreates `dist/` from an
  explicit allowlist containing only `index.html`, `site.css` and `site.js`.
  Only `dist/` is published; function source, tests, documentation and package
  files remain outside the static publish directory.
  `netlify.toml` includes only `node_modules/sharp` (the JavaScript package)
  plus the two **Linux x64** native packages, `@img/sharp-linux-x64` and
  `@img/sharp-libvips-linux-x64`. This is the repository's current x86_64
  deployment target; `netlify.toml` does not itself declare or verify the
  architecture selected for a deployed function. It does **not** include the
  whole `node_modules/@img` tree. The ARM64 packages pinned in `package.json`
  allow installs on ARM64 development machines; they are not packaged into the
  deployed function. Before changing the native-package allowlist, verify the
  actual function architecture and inspect the built function artifact.

## 🔌 API

```
GET /api/index?url=<encoded-image-url>[&quality=60|l=60][&bw=1][&jpeg=1][&max_width=0]
GET /api/health
```

Full contract (status codes, limits, headers):
[`docs/backend-contract.md`](docs/backend-contract.md).

---

## 🚀 Requirements

- **Node.js** ≥ 22.13.0 (`engines` in `package.json`); the root `.nvmrc` is
  the single version source (currently **22.23.5**). Netlify reads it for
  builds, and the CI and Update Yarn lockfile workflows consume it through
  `node-version-file` (the Keep Fork Alive workflow does not use Node.js).
  Avoid adding competing `NODE_VERSION` or `node-version` pins. Netlify
  Functions use the same Node.js major version as the build.
- **Yarn Classic** 1.22.22 (`packageManager`; the repository's `yarn.lock` is
  the authoritative lockfile). Install and run every script with Yarn only:
  npm does not read `yarn.lock` and would re-resolve transitive dependencies
  such as `semver` and `detect-libc`, so the installed set would no longer be
  the one the lockfile pins.
- **Runtime dependency** (exact-pinned): `sharp` 0.35.6, plus its native
  Linux x64/arm64 `@img` packages as `optionalDependencies` (these must stay
  enabled during installation). The current native libvips pins are 1.3.5 for
  both architectures. Only the x64 packages are included in the deployed
  Netlify function (see `netlify.toml`); the arm64 pins support installation
  on ARM64 Linux machines. Upstream fetching uses Node's standard-library
  `node:http`/`node:https`, so there is no HTTP-client dependency.
- **No dev dependencies**: `yarn start` / `yarn dev` run `netlify-cli`
  27.12.0 through `npx`, so CI and Netlify builds install only Sharp, its
  runtime dependencies (`@img/colour`, `detect-libc`, `semver`) and the native
  `@img` packages for the build platform. `yarn.lock` has 32 entries; it also
  records optional packages for other platforms (such as the wasm32 build and
  its helpers `@emnapi/runtime` and `tslib`), which yarn skips on install.

> [!NOTE]
> When bumping `sharp`, bump the four `@img/sharp-*` pins in
> `optionalDependencies` to the versions that `sharp` itself declares, or the
> installed native binary will not match the JavaScript wrapper. CI enforces
> this through `yarn run check`, which runs `yarn run check:sharp-pins`
> (`scripts/check-sharp-pins.mjs`) and verifies that the installed `sharp`
> version exactly matches `package.json`, that all four declared native-package
> pins match Sharp's requirements, and that the native pair for the current Linux
> runtime is installed at the required versions. On Linux x64/ARM64 it checks the
> current architecture and libc variant (glibc or musl); on other developer
> platforms it checks declarations only. Dependabot groups `sharp` and
> `@img/sharp-*` into one PR so bumps arrive together.

## 🧪 Testing

```bash
yarn install --frozen-lockfile --ignore-scripts  # same install policy as CI; optional native packages stay enabled
yarn test                  # all 119 tests across the seven checked-in suites
yarn test:fast             # 63 network-free tests (including the static publish allowlist)
yarn test:integration      # 56 Sharp/loopback tests (compression + request integration)
yarn run check             # full local gate (syntax check of every shipped JS file and build/pin script + Sharp native-pin check + all tests)
```

The install command mirrors CI: it preserves the exact lockfile and skips
third-party lifecycle scripts without disabling optional dependencies, which
Sharp uses to install its platform-specific native binaries.

The 56 integration-test total includes three width-cap boundary cases generated
at runtime; it is not simply the number of statically declared test blocks. The
table below describes what each suite covers. `tests/health.test.js` checks
that every test file is wired into the package scripts, and that `CHANGELOG.md`
contains exactly one release heading matching the current `PROXY_VERSION`; the
displayed test counts are the current totals and must be updated when tests are
added or removed.

> [!IMPORTANT]
> Use `yarn run check` as the release gate, not `yarn check`. `check` is a
> built-in Yarn Classic command (lockfile integrity check) and takes precedence
> over the script. The fast suite alone is only a partial check: it deliberately
> does not exercise Sharp's real decoder or encoder. Run the full gate after
> `yarn install --frozen-lockfile --ignore-scripts`, using Yarn Classic and the Node.js version
> pinned in `.nvmrc`.

> [!NOTE]
> The compression and integration suites exercise Sharp's actual decoder and
> encoder, including multi-frame fixtures. Run them after a project-local
> `yarn install --frozen-lockfile --ignore-scripts` so the native binaries being tested match the
> deployment pins. A globally installed or manually symlinked Sharp may allow
> the tests to run, but it is only a compatibility smoke test—not pinned
> dependency verification. Use `yarn run check` for the release gate. Multi-frame
> fixtures encode each frame separately and join them with Sharp's documented
> `join: { animated: true }` constructor option; `pageHeight` describes the
> resulting stacked image metadata and is not a raw-input option. The pin check
> verifies that the installed Sharp version exactly matches the `sharp` version
> in `package.json`, then checks the four `@img/*` packages against the native
> dependencies required by that release.

CI (`.github/workflows/ci.yml`) runs `yarn run check` on every pull request,
on pushes to `main`, and on manual `workflow_dispatch`, using the Node.js
version in `.nvmrc` and `yarn install --frozen-lockfile --ignore-scripts`.

The manual **Update Yarn lockfile** workflow opens its PR with the
`LOCKFILE_PR_TOKEN` secret when it is set (a fine-grained PAT or GitHub App
token). Without it, the PR is opened with `GITHUB_TOKEN`, which GitHub does not
let trigger other workflows, so run **CI** manually on that branch
(`workflow_dispatch`) before merging.

Suites:

| File | Scope |
|---|---|
| `tests/index.test.js` | Sharp timeout-message classification (including libvips' bare `timeout` token), cacheable handshake, one consistent `Netlify-Vary: query` selector across handshake, method rejection, preflight, invalid URL, private-host and credential responses, literal private-host rejection, shared response headers, integer query parsing, the absent (empty, whitespace-only or null) `quality` fall-through to the legacy `l` alias, fallback-quality calculation, fallback-width generation, raw-query URL extraction (encoded, legacy unencoded, absent), `*.localhost` rejection, the legacy `1.1.x.x/bmi/` URL unwrap, and the rule for when the original may replace WebP output (including EXIF-rotated and multi-frame widths), and rejection of URLs that carry credentials with `400` before any DNS or socket work. No network or Sharp encoding. |
| `tests/health.test.js` | `/api/health`, method handling, consistency of release version, API level, and feature metadata across `package.json`, `util/version.js`, `docs/backend-contract.md`, the release named in `README.md` and the newest `CHANGELOG.md` entry, a guard that all four site-wide security headers in `netlify.toml` match `util/headers.js`, a guard that every header `util/headers.js` sends is documented in the backend contract, a guard that every `tests/*.test.js` file is listed exactly once in the `test:fast` or `test:integration` script (the scripts name files explicitly, so an unlisted suite would silently never run), and a guard that Netlify plus the CI and Update Yarn lockfile workflows use the single Node.js version in `.nvmrc` without a competing `NODE_VERSION` override. |
| `tests/address-policy.test.js` | Every CIDR in both address-policy tables at its boundaries, globally reachable IANA exceptions inside broader parent ranges and their blocked neighbours, IPv6 global-unicast edges, special-purpose fixtures, embedded-IPv4 forms, table-overlap checks, malformed-address rejection, a hostname's DNS answer (mocked `dns.lookup`) pinned exactly when every address is public and rejected with 403 when any address is private, pinned DNS lookup family filtering for single and `all` results (including family mismatch errors), public IP literals being pinned directly (no DNS) while the shared deadline still applies, and a DNS answer with no addresses being reported as a 502 resolution failure rather than a 403 private host. |
| `tests/deploy.test.js` | Runs the static build, checks Netlify publishes `dist/`, verifies the output contains exactly `index.html`, `site.css` and `site.js`, confirms each asset is copied unchanged, proves stale files are removed before publishing, and safely restores any `dist/` output that existed before the test. |
| `tests/site.test.js` | The diagnostics page (`site.js`) evaluated in a `node:vm` context with a minimal fake DOM and a scripted `fetch`, with timers shortened (8 s health/handshake deadlines and a 30 s image-check deadline): a healthy run, verification that the image-check deadline outlasts the server's nominal no-queue request path, strict validation of all three image-size telemetry headers and their arithmetic consistency, a failing health check skipping the rest, a successful image response whose body, CORS header or image-validation telemetry fails its check reported as unexpected rather than as an HTTP status, a handshake timeout after a Sharp failure reported on the handshake rather than skipped, a healthy proxy without Sharp being badged as failed rather than online, a handshake HTTP error after a Sharp failure being badged the same way as a handshake timeout, the server's error message being shown, API-handshake and Cache-Control policy failures reflected in the top-level badge, and response bodies that stall after the headers (handshake and health) ending as a timeout with the button re-enabled, plus a WCAG AA contrast check (4.5:1) of every text colour (body, muted, accent, status and primary-button text) against each surface it is drawn on, in both the dark and light themes, copy-feedback timer reset on repeated clicks, and protection against out-of-order clipboard completions and stale reset callbacks. No browser, no network. |
| `tests/compress.test.js` | Adaptive fallback widths and real Sharp encodes, including tight caps for `max_width` 100, 320 and 800, unrestricted fallback below 16 px, JPEG fallback, large outputs, never-enlarge behavior, `413` when no width fits, undecodable input, truncated-JPEG tolerance, the bounded fallback encode count, and a request-budget `504` regression that simulates a backwards wall-clock adjustment. |
| `tests/integration.test.js` | The handler against a local `node:http` server pinned via a test-only resolver, plus mocked HTTP/TLS socket-lifecycle coverage for stalled connection setup and successful `connect`/`secureConnect` watchdog clearing: transparent JPEG flattening, animated-source passthrough, `quality=0`, `jpeg=true`, unsupported redirect schemes, the `508` redirect limit, redirects into private or local addresses (including IPv4-mapped IPv6) rejected with `403` by the real resolver and address policy on every hop after the first, a delayed test resolver that cannot start an upstream request after the shared deadline, a zero-budget handler request proving that request-start and fallback checks share a monotonic clock despite a forward wall-clock jump, a redirect hostname rejected when the test resolver returns a private-address result, a redirect whose `Location` carries credentials rejected with `502` without its target being requested, `Referer` handling on same/cross-origin redirects, standard redirects (301/302/303/307/308) without a `Location` header mapping to `502`, and non-redirect 3xx responses (including 300 and 304) rejected without following their `Location`, every `x-*` telemetry header being listed in `Access-Control-Expose-Headers`, fixed `Accept`/`User-Agent`/`Accept-Language` and no `Cookie` upstream, legacy and encoded raw-query URLs, upstream timeout, a TCP connect or TLS handshake that never completes (ended by the 5 s connection watchdog, not the 8 s deadline), and HTTP/TLS connections whose delayed response arrives after the connection threshold (proving `connect`/`secureConnect` clears that watchdog), plus mid-body stall mapping, the `413` input-size limit (including a streamed body without Content-Length), a `413` for an animated original above the response target, generic `application/octet-stream` and `binary/octet-stream` image bytes (including a mixed-case label with a parameter) detected by Sharp, a `415` for an explicit non-image Content-Type, a refused connection reported as `502 [ECONNREFUSED]`, malformed redirect Locations and empty or non-identity upstream bodies as `502`, the `413` 6 MP decode limit (single-frame, exactly-at-limit and multi-frame), never-enlarge with detected type, never-enlarge honoring `bw=1` and `max_width` (including the EXIF-rotated width), non-browser formats staying WebP, and WebP telemetry headers, plus the aggregate 6 MP cap on animated `jpeg=1`
  passthrough. |

The seven checked-in suites currently contain 119 tests: 63 in `test:fast` and
56 in `test:integration`. The shared PNG-noise and animated-WebP fixture helpers live
in `tests/fixtures.js`; this is a helper module, not a test suite.

The integration suite uses a small test-only configuration hook in
`functions/index.js` (`configureForTests`) to shorten the deadline and shrink
size limits. Every test that changes a setting restores the suite's base
configuration (`restoreBaseConfig()` in `tests/integration.test.js`) instead of
copying production limits, so a changed default cannot silently diverge from the
tests. It requests `proxy.test`, which the test resolver pins to
`127.0.0.1`; using a literal loopback URL would correctly be rejected by the
production SSRF guard before the resolver is reached. Production defaults are
unchanged and the hook is not reachable from a request.

What the suites do **not** establish: a real HTTPS request or real TLS handshake
timing (the connection-watchdog scenarios use mocked HTTP/TLS sockets; a trusted
test certificate would be needed for a live HTTPS request; pinning uses the same
`lookup` option for both protocols), behavior against real internet hosts, rendering or CORS enforcement
in a real browser (the diagnostics page runs against a fake DOM), or real Netlify latency, peak
memory, cold-start time, deployment artifact size, and concurrent-load safety.
The integration suite now includes two targeted resolver tests: a deliberately
slow test resolver verifies that a result arriving after the shared deadline
cannot start an upstream request, and a simulated private-address DNS result
verifies that a redirect hostname is rejected on the later hop. These tests do
not exercise real DNS server behavior, DNS rebinding in the wild, or live
internet hosts. Validate those separately with a Deploy Preview when changing
DNS or redirect handling.

> [!NOTE]
> **SSRF & DNS Rebinding**: `resolveAndValidateRemoteUrl` resolves the hostname
> via DNS, rejects the request if any resolved address is private, and pins
> the outbound connection to exactly those validated addresses by passing a
> pinned `lookup` function to Node's native `http`/`https.request`
> (`requestPinned` in `functions/index.js`). This closes the standard
> DNS-rebinding TOCTOU gap: the socket can only ever connect to an address
> that was checked milliseconds earlier, and each redirect hop is
> re-resolved, re-checked, and re-pinned the same way. This is implemented
> with the Node standard library only — no third-party HTTP client — which
> also removes an entire class of bundling/runtime interop failures.

---

# Contributing Guidelines

Thank you for considering contributing to **Bandwidth Hero Proxy 2**! This
project is guided by a singular, focused mission:

> **"The easiest, most reliable, free, one-click deployable Bandwidth Hero
> proxy that anyone can deploy in minutes."**

## 🧭 Engineering Principles

Every proposed change or pull request should satisfy at least one of the
following criteria:
* **Makes deployment easier**: Reduces friction or setup steps for new users.
* **Improves reliability**: Hardens error handling, edge cases, timeouts, or
  security boundaries.
* **Improves compatibility**: Fixes issues with legacy/modern browser
  extensions or legitimate image CDNs.
* **Improves performance without increasing complexity**: Speeds up cold
  starts or reduces response latency without adding layers of abstractions.
* **Reduces maintenance burden**: Cleans up obsolete parameters, dead code, or
  refactors safely.

If a proposed change satisfies none of these, it will not be accepted.

### Implementation Preferences:
1. **Prefer simpler code** over clever abstractions.
2. **Prefer fewer dependencies** to keep the footprint tiny.
3. **Prefer backward compatibility** at all times to prevent breaking active
   client extensions.
4. **Prefer serverless-first solutions** matching free tier environments.
5. **Benchmark before optimizing**. Do not optimize based on assumptions.

---

## 📦 Dependency Policy

This project's greatest asset is its minimal size.
- **Justification**: Adding any third-party dependency requires clear
  justification and demonstration of a major benefit that cannot reasonably be
  achieved with Node's standard library.
- **Preference**: Removing or inlining custom utilities is preferred over
  adding packages.
- **Standard Library**: Always prefer native Node.js functionality (e.g.,
  `node:http`/`node:https`, global `Fetch API`, `AbortController`, `Buffer`)
  over third-party equivalents.

---

## 🏷️ Release Policy

- **Patch releases**: Strictly for bug fixes, security patches (e.g. SSRF
  updates), latency improvements, internal code cleanups, and documentation
  corrections.
- **Minor releases**: Adding optional configuration features (e.g. environment
  variables) or new diagnostic tools.
- **Major releases**: Required only for breaking changes to:
  - The API boundaries.
  - Query parameter interfaces.
  - Base64/response format specifications.
  - Overall deployment processes.

Every release must update `package.json`, `util/version.js`,
`docs/backend-contract.md`, `README.md` (release number and test totals) and
`CHANGELOG.md` together. The current tests check that these files agree on the
release number and that `CHANGELOG.md` contains exactly one release heading
for it; they do not validate the prose inside the modification log. Write the
changelog entry as part of the same change. Only record changes that can be
verified; do not reconstruct history from memory.

---

## 🔗 Related projects (not part of this repository)

The projects below are maintained separately and are **not** part of this repository, its build pipeline, or its release cycle. They are listed here for convenience only.

### 🧩 Bandwidth Guardian

[Bandwidth Guardian](https://github.com/anT0ny54/bandwidth-guardian) is the
Chromium extension this proxy is built for. It rewrites image URLs to
`/api/index?url=<encoded>&jpeg=0&bw=<0|1>&quality=<1-100>[&max_width=<px>]`
and reads the `x-bh-*` telemetry headers for its statistics. Its **Test**
button checks the handshake and also reads `/api/health` (version, API level
and Sharp status) next to the configured proxy URL.

### 🌐 Free DNS Services

High-performance DNS utilizing HaGeZi Blocklists (Multi Pro + TIF).

| Blocklist | DNS-over-HTTPS (DoH) |
| :--- | :--- |
| Multi Pro + TIF | `https://freedns.koyeb.app/dns-query` (Recommended) |
| Multi Pro + TIF | `https://dns.mydoh.workers.dev/dns-query` (Recommended) |
| Multi Pro + TIF | `https://dns-pi.vercel.app/api/doh/dns-query` (Recommended) |
| Multi Pro + TIF | `https://dnssix.netlify.app/api/doh/dns-query` |
| Multi Pro + TIF | `https://dns-93aca.containers.snapdeploy.app/dns-query` |
| Multi Pro + TIF | `https://doh-93aca.containers.snapdeploy.app/dns-query` |

## Supporting the Project

If you find this project useful, donations are appreciated:

- **Bitcoin**: `1HntwKxyqGCfnSGvGLMUTRAqLnTvLarAQP`

## License

See [`LICENSE`](LICENSE).
