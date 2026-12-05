import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(root, "dist");
const publicAssets = ["index.html", "site.css", "site.js"];

test("Netlify publishes only the clean allow-listed browser assets", () => {
  const config = readFileSync(path.join(root, "netlify.toml"), "utf8");
  assert.match(config, /^\s*command = "node scripts\/build-site\.mjs"\s*$/m);
  assert.match(config, /^\s*publish = "dist"\s*$/m);
  assert.match(config, /^\s*functions = "functions"\s*$/m,
    "the function source directory must remain outside the static publish directory");

  // Keep a developer's existing build output safe while testing a clean build.
  // A same-filesystem rename is atomic and preserves all existing file contents.
  const backupDirectory = mkdtempSync(path.join(root, ".dist-test-backup-"));
  const backupOutput = path.join(backupDirectory, "dist");
  const preservedMarker = path.join(outputDirectory, "pre-existing-output.txt");
  const markerContents = "preserve pre-existing output";
  let syntheticOutput = false;
  let originalOutputMoved = false;
  let mayRemoveOutput = false;
  let backupNeedsPreservation = false;

  try {
    try {
      lstatSync(outputDirectory);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      // Exercise restoration in CI too, where dist/ normally does not exist.
      syntheticOutput = true;
      mkdirSync(outputDirectory);
      writeFileSync(preservedMarker, markerContents);
    }

    renameSync(outputDirectory, backupOutput);
    originalOutputMoved = true;
    backupNeedsPreservation = true;
    mayRemoveOutput = true;

    // Simulate stale build output and prove the build removes it before publish.
    mkdirSync(outputDirectory, { recursive: true });
    writeFileSync(path.join(outputDirectory, "stale-private-file.txt"), "must not ship");

    execFileSync(process.execPath, [path.join(root, "scripts/build-site.mjs")], {
      cwd: root,
      stdio: "pipe",
    });

    assert.deepEqual(readdirSync(outputDirectory).sort(), publicAssets);
    for (const asset of publicAssets) {
      assert.deepEqual(
        readFileSync(path.join(outputDirectory, asset)),
        readFileSync(path.join(root, asset)),
        `${asset} must be copied without modification`,
      );
    }
  } finally {
    if (mayRemoveOutput || (syntheticOutput && !originalOutputMoved)) {
      rmSync(outputDirectory, { recursive: true, force: true });
    }

    try {
      if (originalOutputMoved) {
        // Do not delete the backup if restoration fails; it still contains user data.
        renameSync(backupOutput, outputDirectory);
        backupNeedsPreservation = false;

        if (syntheticOutput) {
          try {
            assert.equal(readFileSync(preservedMarker, "utf8"), markerContents);
          } finally {
            rmSync(outputDirectory, { recursive: true, force: true });
          }
        }
      }
    } finally {
      if (!backupNeedsPreservation) {
        rmSync(backupDirectory, { recursive: true, force: true });
      }
    }
  }
});
