# Bandwidth Proxy 2 — Backend Contract

| Version | API | Status |
|---|---:|---|
| 2.2.24 | 1 | Stable |
| 2.2.25 | 1 | Stable |
| 2.2.26 | 1 | Stable |
| 2.2.27 | 1 | Stable |
| 2.2.28 | 1 | Stable |
| 2.2.29 | 1 | Stable |
| 2.2.30 | 1 | Stable |

## Endpoint

`GET /api/index`

The endpoint accepts a URL-encoded upstream image and returns a compressed
image. **WebP is the default output**; JPEG is returned only when explicitly
requested. `GET /api/health` provides a lightweight compatibility check.

## Query parameters

| Parameter | Default | Description |
|---|---:|---|
| `url` | — | Full HTTP/HTTPS upstream image URL, URL-encoded (see below) |
| `quality` | `60` | Compression quality, 1–100 |
| `l` | `60` | Legacy alias for `quality` |
| `bw` | `0` | `1` or `true` enables grayscale |
| `jpeg` | `0` | `1` or `true` requests JPEG; any other value (or none) gives WebP |
| `max_width` | `0` | Resize limit in pixels; 0 means no requested limit |

No existing parameter was removed or renamed.

The image URL is read from the raw query string:

- **Encoded** (`url=encodeURIComponent(imageUrl)`, as Bandwidth Guardian
  sends it): the value ends at the next `&` and is decoded once.
- **Unencoded legacy** (value starts with `http://` or `https://`): the image
  URL's own query string leaked into the outer one, so the value is taken
  verbatim up to the first proxy parameter (`&quality=`, `&l=`, `&bw=`,
  `&jpeg=`, `&max_width=`). The complete query is included in the cache key,
  including these legacy keys.

Every `/api/index` response uses the same `Netlify-Vary: query` selector,
including the no-URL handshake, method errors, preflights and image errors.
A request without `url` is the legacy handshake: `200` with the plain-text body
`bandwidth-hero-proxy` and `Cache-Control: public, max-age=300`.

Non-numeric `quality`/`max_width` values fall back to their defaults; numeric
values are clamped (`quality` 1–100, `max_width` 0–8192). `quality=0`
clamps to 1 — a present value is never mistaken for an absent one. An empty or whitespace-only
`quality=` counts as absent, so the legacy `l` alias still applies.

## Limits

| Limit | Value |
|---|---|
| Upstream fetch deadline (DNS resolution + TCP connection establishment + all redirect hops + body download) | 8 s |
| TCP/TLS connection-establishment watchdog (runs until `connect`/`secureConnect`; aborts the shared controller → `504`) | 5 s |
| Connected-socket inactivity timeout (`ClientRequest.setTimeout()`, active after connection and reset by socket activity; aborts the shared controller → `504`) | 5 s |
| DNS lookup timeout (per hop, also bounded by the deadline above) | 2 s |
| Redirects followed | 5 |
| Source image size | 15 MiB (15 × 1024 × 1024 bytes) |
| Source image pixels | 6 MP (6,000,000; for multi-frame input, all frames counted together) |
| Response size target (before base64) | 4.3 MB (4,300,000 bytes) |
| Sharp processing timeout | 8 s per pipeline; libuv queue wait is excluded |
| Request budget (no new fallback encode starts after it) | 20 s from request start |
| Fallback encodes after the first encode | 5 |

Netlify's [current Functions configuration documentation](https://docs.netlify.com/build/functions/configuration/)
lists a 60 s synchronous execution limit and marks it non-configurable. The
budget only stops *new* fallback encodes, so the nominal no-queue request
duration is a last encode that starts just before 20 s and runs for the 8 s Sharp
processing timeout: about 28 s. This is not a hard wall-clock bound: Sharp
excludes time waiting for a libuv worker from its processing timeout, so queue
contention in any pipeline can increase elapsed time and consume the remaining
headroom before Netlify's 60 s platform limit. Monitor real deployment latency
and concurrent load rather than treating 28 s as a guaranteed upper bound.
When deploying behind a different platform or gateway with a shorter execution
cap, tune `REQUEST_BUDGET_MS` and the Sharp
processing timeout in `functions/index.js` so an in-flight encode can finish
before that cap; otherwise the platform may end the request with an opaque
gateway error instead of the proxy's `504`.

## Serverless image-processing defaults

- Sharp WebP uses `effort: 4` to favor response time over maximum compression effort, `smartSubsample: true`, and `mixed: true` for animated input only. `minSize` is not used (animation-only, ~3× slower for the same size in local measurements).
- When the output would exceed the response target, one lower-quality encode is tried when the requested quality is above its codec floor (WebP 10; JPEG 20). At or below that floor, the duplicate-quality pass is skipped. Narrower widths are then chosen by a size model (size ∝ width^k, re-fitted from the last two measurements), within the fallback-encode and request-budget limits above.
- Sharp uses `concurrency(1)` to keep per-image native thread usage predictable; this does not cap concurrent function invocations.
- Each Sharp/libvips pipeline has an 8 s processing timeout. Sharp excludes time spent waiting for a libuv worker, and the timeout is per pipeline rather than a whole-request deadline.
- Decoding uses `failOn: "none"`, so truncated or slightly corrupt images (common on real sites) are still compressed instead of failing; non-image data still fails. The pixel limit and processing timeout always apply.
- Input images are limited to 6 MP by default (`MAX_INPUT_PIXELS` in `functions/index.js`). Header metadata is checked before any passthrough or decode, and multi-frame dimensions are treated as one vertically stacked image so all frames count toward the limit. An image above it is rejected with `413`. Sharp's decode-time pixel limit remains enabled as a second guard. Increase only after measuring peak memory and concurrent-request behavior on a Netlify deploy preview.
- Sharp cache and Node/libuv thread-pool defaults are unchanged until benchmarks show they are a bottleneck.
- Each fallback encode re-decodes the source. Decoding once to raw pixels was measured (3000×2000 JPEG, four probe widths): 805 ms vs 897 ms, about 10% faster, but it holds up to ~24 MB of raw RGBA for a 6 MP input. It is not used; libvips shrink-on-load already makes narrow re-decodes cheap.

These are conservative defaults, not measured performance guarantees. Validate with representative JPEG, PNG, WebP, and animated inputs before production rollout.

## Compatibility

The proxy preserves:

- `bandwidth-hero-proxy` no-URL handshake
- `quality` and `l`
- `jpeg=1` and `bw=1` (`true` is accepted for both)
- unencoded legacy `url` values
- relative upstream redirects
- legacy `x-original-size`, `x-compressed-size`, `x-bytes-saved`
- `x-bh-*` telemetry headers

These are the parameters and response conventions used by Bandwidth Guardian
and Bandwidth Hero MV3. The current Bandwidth Guardian implementation builds
proxy URLs with `url`, `jpeg`, `bw`, `quality`, and optional `max_width`, and
uses the telemetry headers for statistics.

## Successful image response

```text
HTTP/1.1 200 OK
Content-Type: image/webp
X-BH-Backend: bandwidth-proxy-2
X-BH-Version: 2.2.30
X-BH-Api: 1
X-BH-Features: webp,grayscale,maxwidth,stats
X-BH-Original-Size: <bytes>
X-BH-Compressed-Size: <bytes>
X-BH-Bytes-Saved: <bytes>
X-Original-Size: <bytes>
X-Compressed-Size: <bytes>
X-Bytes-Saved: <bytes>
```

When `jpeg=1` is requested and the accepted source is multi-frame (any
raster format: GIF/WebP/TIFF/APNG/animated AVIF/HEIF), the original animated
bytes are returned unmodified, because JPEG cannot carry animation. The proxy
probes accepted upstream responses whose Content-Type is absent, `image/*`, or a
generic binary type (`application/octet-stream` or `binary/octet-stream`),
detecting `metadata.pages` from the bytes rather than trusting the MIME label.
Explicit non-image Content-Type values are rejected with `415` before the body
is read. `bw` and `max_width` are not
applied on the animated passthrough path, since the bytes are returned as they
are; WebP output applies both. If the accepted bytes exceed the 4.3 MB response
target, the request fails with `413` rather than producing a response Netlify
would reject.

For WebP output, if the encoded representation would be equal to or larger
than the original (including an exact size tie), the original image bytes are
returned instead. In this branch, the response's compressed-size and
original-size telemetry values are equal. This applies only when the original
is a browser-safe format (JPEG, PNG, GIF, WebP, AVIF) and already satisfies the
request: its displayed width is at most `max_width` (when set; EXIF orientations
5–8 swap the stored width and height, so the rotated width is used), and it is
already grayscale when `bw=1`.
Otherwise the WebP output is returned so grayscale and width limits are always
honored; that output may be larger than the original. The media type is
detected from the bytes, not taken from the upstream `Content-Type`. Any other
format (TIFF, HEIC, JPEG XL, SVG) is always returned as WebP, even when larger.
Explicit `jpeg=1` requests for static images are always returned as JPEG.

## CORS

Every response (images, errors, the handshake, `/api/health` and `OPTIONS`
preflights) carries these headers from `util/headers.js`:

```text
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET, OPTIONS
Access-Control-Allow-Headers: Content-Type
Access-Control-Max-Age: 86400
Access-Control-Expose-Headers: X-BH-Backend, X-BH-Version, X-BH-Api, X-BH-Features, X-BH-Original-Size, X-BH-Compressed-Size, X-BH-Bytes-Saved, X-Original-Size, X-Compressed-Size, X-Bytes-Saved
Cross-Origin-Resource-Policy: cross-origin
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

The last four are the security headers. Function responses set them through
`util/headers.js`; the site-wide `[[headers]]` block in `netlify.toml` applies
the same values to static pages only. Netlify does not apply that block to
function responses. A test in `tests/health.test.js` keeps both policies in step.

`Access-Control-Expose-Headers` lists the telemetry headers shown above.
Without it, a caller that is subject to CORS (a web page, or a content script
making a cross-origin request) cannot read them from a successful response.
Releases before 2.2.24 did not send it. The integration suite fails if a
telemetry header is sent but not exposed, or exposed but never sent.

## Error responses

Image-endpoint errors are plain text with an appropriate status code and always
carry `Cache-Control: private, no-store`. The health endpoint's own 405 reply
uses `Cache-Control: no-store` instead, because its JSON body is never cached.
Connector-level failures (the upstream could not be reached at all) return
`502 Upstream connection failed [<code>].` with the underlying error code, so
a broken deployment is diagnosable from the response body.

### Status codes

| Status | Meaning |
|---:|---|
| 200 | Image, or the handshake when `url` is absent |
| 204 | CORS preflight (`OPTIONS`) |
| 400 | `url` is not a valid HTTP/HTTPS URL, or it contains credentials (`user:pass@host`) |
| 403 | `url` is a literal private/local host, a hostname resolved to a private address, or a redirect led to a private address |
| 405 | Method other than `GET`/`OPTIONS` (`Allow: GET, OPTIONS`) |
| 413 | Source above 15 MiB or above the 6 MP decoding limit, optimized output cannot fit the response target within the fallback-encode limit, or original bytes above the target would have to be returned unmodified |
| 415 | Upstream explicitly returned a non-image `Content-Type` other than a generic binary type, `application/octet-stream` or `binary/octet-stream` (S3's historical default label), which is checked against the actual bytes by Sharp |
| 4xx/5xx | Upstream error statuses are passed through |
| 500 | Other processing failure (for example, undecodable image data) |
| 502 | DNS failure, upstream connection failure `[<code>]`, invalid redirect (including one whose `Location` carries credentials), an empty upstream body, a `Content-Encoding` other than `identity`, or an upstream non-success status outside 400–599 (including non-redirect 3xx responses) |
| 503 | Sharp is unavailable on the runtime |
| 504 | Upstream deadline, TCP/TLS connection-establishment watchdog, connected-socket inactivity timeout (including a body that stalls mid-download), Sharp processing timeout, or request budget exhausted before a fitting output was found |
| 508 | More than 5 redirects |

## Security

- Only HTTP and HTTPS URLs are accepted.
- URLs with embedded credentials (`user:pass@host`) are refused with `400`, and a redirect whose
  `Location` adds them is a `502`. Credentials are therefore never sent upstream as an
  `Authorization` header and never stored in the public CDN cache key.
- `localhost`, every `*.localhost` name (RFC 6761), loopback, RFC1918, link-local, CGNAT, multicast and other private
  or special-purpose address ranges are rejected; see
  [Address policy](#address-policy) for the exact ranges.
- DNS answers are resolved and checked before every upstream request, and the
  outbound connection is pinned to exactly those validated addresses via the
  `lookup` option of Node's native `http`/`https.request`, so a hostname can't
  rebind to a private address between the check and the connection.
- Only standard redirect statuses (`301`, `302`, `303`, `307`, `308`) are
  followed. Other non-success 3xx responses (including `300` and `304`) are
  returned as `502` even when they include a `Location` header.
- Redirect destinations are re-resolved, re-checked, and re-pinned the same
  way before each hop is fetched.
- Cookies are never forwarded upstream (a browser only sends the proxy
  origin's own cookies to the proxy). `Referer` is forwarded and stripped
  when a redirect crosses origins; same-origin redirects keep it.
- The upstream `Accept`, `User-Agent` and `Accept-Language` headers are fixed
  rather than copied from the client, so a CDN that negotiates or sniffs on
  them cannot place one client's variant into the shared cache.
- IPv6 addresses that embed an IPv4 address (IPv4-mapped, NAT64 and 6to4) are
  judged by the embedded IPv4 address.
- One 8 s deadline covers DNS resolution, TCP connection establishment,
  every redirect hop and the body download. DNS resolution observes the same
  abort signal; the deadline is checked before each hop and immediately before
  opening each upstream socket. A DNS answer that arrives after the deadline
  is discarded, so no upstream request starts after it (`504`). Node's
  `ClientRequest.setTimeout()` only starts after the socket connects, so a
  separate 5 s watchdog runs through TCP `connect` or TLS `secureConnect` to
  bound connection establishment. After connection, a separate 5 s socket
  inactivity timeout resets on activity and covers a stalled response body.
  Both timers abort the same controller and return `504`; the shared 8 s
  deadline remains the overall bound across DNS, redirects and body download.
- Upstream response headers are allow-listed (`etag`, `last-modified`,
  `expires`) and are forwarded only when the original bytes are returned; a
  re-encoded image is a new representation and gets none of them.

### Address policy

The policy is table-driven (`BLOCKED_IPV4_CIDRS`, `BLOCKED_IPV6_CIDRS`,
`ALLOWED_IPV4_CIDRS` and `ALLOWED_IPV6_CIDRS` in `util/validate.js`) and is
checked against the IANA special-purpose registries.
Every address a hostname resolves to must pass; one blocked answer rejects the
whole request.

**IPv4: rejected ranges** (everything else is allowed)

| Range | Purpose |
|---|---|
| `0.0.0.0/8` | "This network" |
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | Private use (RFC 1918) |
| `100.64.0.0/10` | Shared address space / CGNAT |
| `127.0.0.0/8` | Loopback |
| `169.254.0.0/16` | Link-local (includes cloud metadata endpoints) |
| `192.0.0.0/24` except `192.0.0.9/32` and `192.0.0.10/32` | IETF protocol assignments; the two more-specific anycast allocations are globally reachable exceptions |
| `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24` | Documentation (TEST-NET-1/2/3) |
| `192.88.99.0/24` | Deprecated 6to4 relay anycast |
| `198.18.0.0/15` | Benchmarking |
| `224.0.0.0/4` | Multicast |
| `240.0.0.0/4` | Reserved, including `255.255.255.255` |

Outside `192.0.0.0/24` and `192.0.2.0/24`, the rest of `192.0.0.0/16` is
ordinary public address space and is allowed. The more-specific `192.0.0.9/32` (PCP Anycast) and `192.0.0.10/32` (TURN Anycast)
allocations are also allowed because IANA marks them Globally Reachable; all
other addresses in `192.0.0.0/24` remain blocked.

**IPv6: rule set**

1. IPv4-mapped (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`)
   addresses are judged by the IPv4 address they embed, using the table above.
2. Only global unicast `2000::/3` can be allowed. Everything outside it is
   rejected: unspecified and loopback, the deprecated IPv4-compatible `::/96`,
   discard `100::/64`, local-use NAT64 `64:ff9b:1::/48`, unique-local
   `fc00::/7`, link-local `fe80::/10`, site-local `fec0::/10`, multicast
   `ff00::/8`, and all other unassigned space.
3. Inside `2000::/3` these ranges are rejected: `2001::/23` (IETF protocol
   assignments: Teredo, benchmarking, ORCHID, AMT and others),
   `2001:db8::/32` (documentation) and `3fff::/20` (documentation).
4. More-specific allocations inside `2001::/23` are exceptions when IANA marks
   them Globally Reachable. These exact allocations are allowed:
   - `2001:1::1/128` — Port Control Protocol Anycast
   - `2001:1::2/128` — TURN Anycast
   - `2001:1::3/128` — DNS-SD Service Registration Protocol Anycast
   - `2001:3::/32` — Automatic Multicast Tunneling (AMT)
   - `2001:4:112::/48` — AS112-v6
   - `2001:20::/28` — ORCHIDv2
   - `2001:30::/28` — Drone Remote ID Protocol Entity Tags
5. All other addresses in `2000::/3` are allowed. Allocated global unicast
   space is deliberately not blanket-blocked.

Malformed or unparseable addresses are rejected.

This is a connection-target policy for an outbound proxy. It does not claim
that allowed addresses are reachable or safe in a particular network
environment.

## Caching

Image responses use a 24-hour browser cache and a 30-day Netlify CDN cache:

```text
Cache-Control: public, max-age=86400, s-maxage=2592000, stale-while-revalidate=604800
Netlify-CDN-Cache-Control: public, durable, s-maxage=2592000, stale-while-revalidate=604800
Netlify-Vary: query
Vary: Referer, DNT
```

Every response from `/api/index` returns the same `Netlify-Vary: query`
instruction, including the handshake, preflight, method errors and image
errors. Netlify requires a URL to keep the same `Netlify-Vary` selector across
all responses; otherwise, the first cached response's selector takes
precedence. The complete query string is part of the cache key so unencoded
legacy URLs, whose own parameters (for example `w` and `h`) leak into the proxy
query, cannot collide with another upstream image. Only successful image
responses use the public browser/CDN cache policy shown above. The handshake
uses `Cache-Control: public, max-age=300`; all endpoint errors and preflights
use `private, no-store`.

`Referer` (kept for hotlink protection) and `DNT` are forwarded upstream and can
change the returned image. They are therefore listed in the standard HTTP
`Vary` response header. Netlify respects standard `Vary` alongside
`Netlify-Vary`; `Referer` cannot be selected through Netlify's `Netlify-Vary`
header selector. This creates separate cache variants for different referring
pages and DNT values, trading some cache reuse for correct, isolated responses.
The upstream `Accept`, `User-Agent` and `Accept-Language` remain fixed and do
not need to vary the cache key.

## Netlify deployment

The static build command (`node scripts/build-site.mjs`) recreates `dist/` and
copies only `index.html`, `site.css` and `site.js`. Netlify publishes `dist/`,
not the repository root, so function source, tests, documentation and dependency
manifests are not included in the static site. Keep the public asset allowlist
in the build script explicit and update `tests/deploy.test.js` when the site
assets change.

The project uses esbuild bundling and explicitly externalizes Sharp. `netlify.toml`
includes only `node_modules/sharp` and the Linux x64 native packages
(`@img/sharp-linux-x64`, `@img/sharp-libvips-linux-x64`) in the function; the
ARM64 packages listed in `package.json` support installs on ARM64 machines and
are not packaged. Sharp optional dependencies must remain enabled during
installation. Upstream fetches use only Node standard-library
modules (`node:http` / `node:https`).

Netlify's buffered synchronous function responses are limited to 6 MB. Because
binary Lambda-style responses are base64 encoded (~30% overhead), this build
keeps optimized image output below a 4.3 MB binary safety target when
necessary. Normal images are unaffected; only oversized outputs enter the
adaptive quality/resize fallback.
