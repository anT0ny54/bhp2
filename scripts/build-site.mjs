import { copyFile, mkdir, rm } from "node:fs/promises";

// Publish only the browser-facing files. Recreate dist on each build so stale
// or manually added files from an earlier build can never be deployed.
const outputDirectory = new URL("../dist/", import.meta.url);
const publicAssets = ["index.html", "site.css", "site.js"];

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });

for (const asset of publicAssets) {
  await copyFile(
    new URL(`../${asset}`, import.meta.url),
    new URL(asset, outputDirectory),
  );
}

console.log(`Prepared ${publicAssets.length} public assets in dist/.`);
