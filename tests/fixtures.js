// Shared fixtures for the Sharp-backed suites. Not a test file: the suites are
// listed explicitly in package.json, and tests/health.test.js only checks *.test.js.
import crypto from "node:crypto";
import sharp from "sharp";

// Incompressible RGB noise as a PNG: output size is predictable and always large.
export function noisePng(width, height) {
  return sharp(crypto.randomBytes(width * height * 3), {
    raw: { width, height, channels: 3 },
  }).png().toBuffer();
}

// Build a real multi-frame WebP. Raw input options describe one pixel buffer
// (width, height and channels); pageHeight is output metadata, not a raw-input
// option. Encode each frame, then use Sharp's animated join mode to preserve
// frame boundaries in the generated fixture.
export async function animatedWebp(width, height, colors) {
  if (!Array.isArray(colors) || colors.length < 2) {
    throw new TypeError("animatedWebp requires at least two frame colours");
  }

  const frames = await Promise.all(colors.map((background) => sharp({
    create: { width, height, channels: 3, background },
  }).png().toBuffer()));

  const { data, info } = await sharp(frames, { join: { animated: true } })
    .webp({ delay: colors.map(() => 100), loop: 0 })
    .toBuffer({ resolveWithObject: true });

  if (info.pages !== colors.length) {
    throw new Error(`animatedWebp fixture expected ${colors.length} frames, got ${info.pages ?? 1}`);
  }
  return data;
}
