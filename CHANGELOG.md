# Changelog

All notable changes to this project are documented in this file. Versioning
follows the Release Policy section of [README.md](README.md): every
release updates `package.json`, `util/version.js`, `docs/backend-contract.md`,
`README.md` and this file together.

Only the latest release and its most recent modification log are kept here.
Releases before 2.2.25 are not recorded here; their history is available in
the git log and is deliberately not reconstructed from memory.

## [2.2.29]

Latest modification log: repository review pass covering dead code, conflicts,
bugs and optimization opportunities. The project release remains **2.2.29**; no
project version or next-version value was changed, and no dependency was added,
removed or updated.

### Fixed

- `getQualityParameter` treated a `null` `quality` as present, so it shadowed the
  legacy `l` alias and the request silently used the default quality (60). A
  `null` (or `undefined`) `quality` now falls through to `l`, as the code comment
  and the README already described. Netlify never sends null query values, so
  production traffic is unaffected. A new assertion in the existing legacy-alias
  test in `tests/index.test.js` fails on the previous code and passes on this one.
- `README.md`: the `tests/index.test.js` suite description repeated "method
  handling" and "invalid URL"; the duplicates are removed and the null case is
  documented.

### Reviewed and not changed

- Source review: every shipped file was read (`functions/`, `util/`, `site.js`,
  `site.css`, `index.html`, `scripts/`, `netlify.toml`, `package.json`, the
  workflows, `dependabot.yml`, every test file, `docs/backend-contract.md`,
  `README.md`).
- Dead-code scan: a mechanical scan of every module-level declaration, CSS class
  selector and HTML id found no unused code. Two exports are used only by tests,
  `resetConfigForTests` and `isPrivateIp`; they are the documented test seams and
  were kept.
- Resolver seam: `fetchImage` resolves every hop through `settings.resolveRemoteUrl`,
  so the pinned test resolver used by the integration suite is effective. This
  was checked by running the handler with an injected resolver.
- Documentation against code: release number, test totals (63 fast, 53
  integration, 116 overall), the 32 `yarn.lock` entries, the nine syntax-checked
  files, status codes, limits and headers in the contract agree with the
  implementation.
- Optimization: none applied. The candidates reviewed (the probe and encode each
  creating a Sharp pipeline, the per-call filtering of the fallback width ladder,
  and regenerating the same animated fixture across integration tests) are either
  deliberate, documented trade-offs or save negligible time. The project rule is
  to benchmark before optimizing, and Sharp could not be run here to benchmark.

### Verification

- `test:fast`: 63 of 63 passed, run in this review environment on the five
  network-free suites (`index`, `health`, `address-policy`, `site`, `deploy`).
- The package's `validate` syntax checks passed on all nine shipped JavaScript and
  MJS files, and the test files parse.
- The new `null` assertion was confirmed to fail on the previous code.
- Not run here: `test:integration` (`compress` and `integration` suites). Sharp is
  not installed in this environment and it has no network access. These suites
  and `yarn run check` must run in CI with a project-local
  `yarn install --frozen-lockfile` before release. The `null` change is not on any
  Sharp code path.

### Not verified here

- `yarn install --frozen-lockfile` and `yarn run check` were not run, because
  Yarn Classic and network access are not available in this environment.
- The GitHub Actions versions (`actions/checkout@v7`, `actions/setup-node@v7`,
  `peter-evans/create-pull-request@v8`), and the packaging of Sharp's transitive
  runtime dependencies in the Netlify function, could not be checked offline.
  Confirm both on the next CI run and on a Deploy Preview.
- `/api/health` returns Sharp's load error text, which can include module paths.
  This is intentional for diagnostics and was left unchanged.
