// Health-endpoint tests (network-free; sharp is a local dependency).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

import { handler } from "../functions/health.js";
import { PROXY_VERSION, API_VERSION, FEATURES } from "../util/version.js";
import { BASE_HEADERS } from "../util/headers.js";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const backendContract = readFileSync(new URL("../docs/backend-contract.md", import.meta.url), "utf8");
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const netlifyToml = readFileSync(new URL("../netlify.toml", import.meta.url), "utf8");
const nodeVersion = readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
const ciWorkflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const lockfileWorkflow = readFileSync(new URL("../.github/workflows/update-yarn-lock.yml", import.meta.url), "utf8");

test("release version and feature metadata stay in sync", () => {
  const contractLines = backendContract.split(/\r?\n/).map((line) => line.trim());
  assert.equal(packageJson.version, PROXY_VERSION);
  assert.ok(contractLines.includes(`| ${PROXY_VERSION} | ${API_VERSION} | Stable |`));
  assert.ok(backendContract.includes(`X-BH-Features: ${FEATURES.join(",")}`));
  assert.ok(backendContract.includes(`X-BH-Version: ${PROXY_VERSION}`));
  // The README names the current release and the changelog retains exactly
  // one heading for it; this also catches duplicated latest-release headings.
  assert.ok(readme.includes(`**${PROXY_VERSION}**`), "README.md must name the current release");
  const changelogVersions = [...changelog.matchAll(/^## \[([^\]]+)\]/gm)].map((match) => match[1]);
  assert.deepEqual(changelogVersions, [PROXY_VERSION],
    "CHANGELOG.md must contain exactly one heading for the current release");
});

// Netlify [[headers]] applies to static files, not function responses. Keep the
// static-page values in parity with the function headers in util/headers.js.
// Each must appear exactly once in netlify.toml.
test("netlify.toml's site-wide security headers match util/headers.js", () => {
  for (const name of ["X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy", "Permissions-Policy"]) {
    const values = [...netlifyToml.matchAll(new RegExp(`^\\s*${name} = "([^"]*)"`, "gm"))].map((m) => m[1]);
    assert.equal(values.length, 1, `${name} must be set exactly once in netlify.toml`);
    assert.equal(values[0], BASE_HEADERS[name.toLowerCase()], `${name} differs from util/headers.js`);
  }
});

test("Netlify and GitHub Actions use the single Node.js version in .nvmrc", () => {
  assert.match(nodeVersion, /^\d+\.\d+\.\d+$/, ".nvmrc must contain an exact Node.js version");

  for (const [name, workflow] of [
    ["CI", ciWorkflow],
    ["Update Yarn lockfile", lockfileWorkflow],
  ]) {
    assert.match(workflow, /^\s*node-version-file: "\.nvmrc"\s*$/m, `${name} must read .nvmrc`);
    assert.doesNotMatch(workflow, /^\s*node-version:/m, `${name} must not define a competing Node.js pin`);
  }

  assert.doesNotMatch(netlifyToml, /^\s*NODE_VERSION\s*=/m,
    "netlify.toml must not override the root .nvmrc version");

  const minimum = packageJson.engines.node.match(/^>=(\d+)\.(\d+)\.(\d+)$/);
  const configured = nodeVersion.match(/^(\d+)\.(\d+)\.(\d+)$/);
  assert.ok(minimum, "package.json must declare a simple minimum Node.js version");
  assert.ok(configured, ".nvmrc must be a valid exact Node.js version");
  const actualParts = configured.slice(1).map(Number);
  const minimumParts = minimum.slice(1).map(Number);
  const meetsMinimum = actualParts[0] > minimumParts[0]
    || (actualParts[0] === minimumParts[0] && actualParts[1] > minimumParts[1])
    || (actualParts[0] === minimumParts[0] && actualParts[1] === minimumParts[1]
      && actualParts[2] >= minimumParts[2]);
  assert.ok(meetsMinimum, `.nvmrc version ${nodeVersion} must satisfy ${packageJson.engines.node}`);
});

test("GET returns ok with version, api level and features", async () => {
  const response = await handler({ httpMethod: "GET" });
  assert.equal(response.statusCode, 200);
  for (const [name, value] of Object.entries(BASE_HEADERS)) {
    assert.equal(response.headers[name], value, `missing header ${name}`);
  }
  assert.match(response.headers["content-type"], /application\/json/);
  const body = JSON.parse(response.body);
  assert.equal(body.status, "ok");
  assert.equal(body.version, PROXY_VERSION);
  assert.equal(body.api, Number(API_VERSION)); // version and API level are distinct
  assert.deepEqual(body.features, [...FEATURES]);
  assert.equal(typeof body.sharp.available, "boolean");
  assert.equal(response.headers["cache-control"], "no-store");
});

test("non-GET methods are rejected with 405", async () => {
  const response = await handler({ httpMethod: "POST" });
  assert.equal(response.statusCode, 405);
  assert.equal(response.headers.allow, "GET, OPTIONS");
  assert.match(response.headers["content-type"], /text\/plain/);
});

test("OPTIONS is answered with 204", async () => {
  const response = await handler({ httpMethod: "OPTIONS" });
  assert.equal(response.statusCode, 204);
});

// package.json lists test files explicitly, so a new *.test.js that is not added
// to the scripts would silently never run in CI.
test("every test file is wired into exactly one of the package.json suites", () => {
  const files = readdirSync(new URL("../tests/", import.meta.url))
    .filter((name) => name.endsWith(".test.js"))
    .map((name) => `tests/${name}`)
    .sort();
  const listed = (script) => packageJson.scripts[script].split(/\s+/).filter((part) => part.endsWith(".test.js"));
  const fast = listed("test:fast");
  const integration = listed("test:integration");
  const all = [...fast, ...integration];
  assert.equal(packageJson.scripts.test, "yarn run test:fast && yarn run test:integration", '"test" must run both suites');
  assert.equal(new Set(all).size, all.length, "a test file must not be listed more than once");
  assert.deepEqual(all.sort(), files, "test:fast and test:integration must list exactly the files in tests/, each once");
});

// Every header util/headers.js sends with each response must be named in the
// backend contract, so the documented CORS/security surface cannot silently lag
// behind the code. Header names are compared in their title-cased form.
test("every header sent by util/headers.js is documented in the backend contract", () => {
  for (const name of Object.keys(BASE_HEADERS)) {
    const documented = name.split("-").map((part) => part[0].toUpperCase() + part.slice(1)).join("-");
    assert.ok(backendContract.includes(`${documented}:`), `${documented} is sent but not documented in docs/backend-contract.md`);
  }
});
