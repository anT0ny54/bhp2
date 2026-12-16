# Changelog

All notable changes to this project are documented in this file. Versioning
follows the Release Policy section of [README.md](README.md): every
release updates `package.json`, `util/version.js`, `docs/backend-contract.md`,
`README.md` and this file together.

Only the latest release and its most recent modification log are kept here.
Releases before 2.2.25 are not recorded here; their history is available in
the git log and is deliberately not reconstructed from memory.

## [2.2.30]

Latest modification log: full-source review of `bhp2-main.zip` on 2026-12-16.
No version bump: the release stays at **2.2.30** (patch level, API level 1).
This review changed no code, configuration, dependency or API surface; only
`README.md` and this file were updated.

### Release 2.2.30

- Valid image bytes labelled `binary/octet-stream` were refused with `415`,
  while the same bytes labelled `application/octet-stream` were accepted. Both
  generic labels are now handled the same way (`GENERIC_BINARY_TYPES` in
  `functions/index.js`; case-insensitive, parameters ignored). Explicit
  non-image types such as `text/html` are still rejected with `415`.
- `tests/integration.test.js` covers `application/octet-stream`,
  `binary/octet-stream` and a mixed-case label with a parameter.
- `docs/backend-contract.md` and `README.md` list both generic binary types.

### Review scope and findings

- Read all 34 project files in full, including the complete `yarn.lock`
  (32 entries, all consistent with the pins in `package.json`).
- Dead or redundant code: none. Every top-level declaration in the 17
  JavaScript and ES-module files (178 in total) is referenced, and every
  import binding is used. The exported `isPrivateIp` is a deliberate test hook
  used by `tests/address-policy.test.js`, so it stays.
- Conflicts: none. `package.json`, `.nvmrc`, `netlify.toml`, the three workflows,
  `dependabot.yml`, `util/version.js`, `docs/backend-contract.md` and the
  numbers in `README.md` (timeouts, redirect, size and pixel limits, status
  codes, cache headers, test counts, lockfile entries) agree with each other and
  with the code constants.
- Bugs: none reproduced. Probes against a loopback upstream confirmed that PNG
  and JPEG sources are compressed as documented, and that undecodable bytes
  under a generic label return the documented `500`. The Sharp build in use
  cannot decode PDF, so PDF bytes are not converted.
- Optimization: none applied. The remaining per-request cost is Sharp decode
  and encode. The project's policy is to benchmark before changing anything,
  and this review did not run a benchmark, so no speed-up is claimed.

### Verification

- Node.js v22.23.5 (the version in `.nvmrc`) on Linux x64, glibc 2.39.
- Yarn Classic 1.22.22 (the `packageManager` version):
  `yarn install --frozen-lockfile --ignore-scripts`, which installed Sharp
  0.35.6 and its native `@img` packages from the lockfile (no symlink).
- `yarn run check`: passed (exit 0).
  - `validate`: every shipped JavaScript file and build or pin script parses.
  - `check:sharp-pins`: "Sharp 0.35.6 pins match package.json; @img/sharp-linux-x64
    and @img/sharp-libvips-linux-x64 are installed at the required versions."
  - `test:fast`: 63 of 63 passed.
  - `test:integration`: 56 of 56 passed, against the real pinned Sharp.

### Not verified

- A live Netlify deployment bundle, real production latency and cold-start
  time, peak memory and concurrent-load behaviour.
- Real internet upstreams, real HTTPS and IPv6 connectivity, and behaviour on
  ARM64 or musl hosts.
- How real CDNs and object stores label their images beyond the documented
  `binary/octet-stream` default.
