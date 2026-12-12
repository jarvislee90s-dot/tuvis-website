#!/usr/bin/env node
/**
 * Verify a built world bundle (default: dist/world/v1).
 *
 * Checks that the build actually shipped what the handoff pack declares:
 * manifest/scene/content present, every manifest asset present with a matching
 * SHA-256, each asset decodable as WebP with the declared size, and no stale
 * pre-WebP PNG left behind. Run after `vite build`, in environments without
 * network access (CI), against the committed handoff pack as the only source.
 *
 * Usage: node scripts/verify-built-world.mjs [dir]
 */
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DIR = "dist/world/v1";

function fail(message) {
  throw new Error(`verify-built-world: ${message}`);
}

/** Canvas size + alpha flag from a WebP VP8L / VP8X header. */
function webpInfo(data, id) {
  if (data.length < 30) fail(`truncated WebP: ${id}`);
  if (data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WEBP") {
    fail(`not WebP: ${id}`);
  }
  const fourcc = data.toString("ascii", 12, 16);
  if (fourcc === "VP8L") {
    if (data[20] !== 0x2f) fail(`bad VP8L signature: ${id}`);
    const bits = data.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
      alpha: ((bits >> 28) & 1) === 1,
    };
  }
  if (fourcc === "VP8X") {
    return {
      width: (data[24] | (data[25] << 8) | (data[26] << 16)) + 1,
      height: (data[27] | (data[28] << 8) | (data[29] << 16)) + 1,
      alpha: (data[20] & 0x10) !== 0,
    };
  }
  fail(`unsupported WebP chunk ${fourcc}: ${id}`);
}

async function listFiles(root, base = root) {
  const found = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) found.push(...(await listFiles(full, base)));
    else found.push(resolve(full).slice(resolve(base).length + 1).replaceAll("\\", "/"));
  }
  return found;
}

export async function verifyBuiltWorld(dir = DEFAULT_DIR) {
  const root = resolve(dir);
  const manifestRaw = await readFile(join(root, "manifest.json"), "utf8").catch(() => fail(`missing ${dir}/manifest.json`));
  const manifest = JSON.parse(manifestRaw);

  const assetIds = Object.keys(manifest.assets ?? {});
  if (assetIds.length === 0) fail("manifest.assets is empty");

  for (const relative of [manifest.scenePath, manifest.contentPath]) {
    if (typeof relative !== "string" || relative.length === 0) fail("manifest is missing scenePath/contentPath");
    await readFile(join(root, relative)).catch(() => fail(`missing ${relative}`));
  }

  let alphaChecked = 0;
  for (const id of assetIds) {
    const asset = manifest.assets[id];
    if (!asset?.path?.endsWith(".webp")) fail(`asset ${id} is not WebP: ${asset?.path}`);
    let data;
    try {
      data = await readFile(join(root, asset.path));
    } catch {
      fail(`missing asset ${id}: ${asset.path}`);
    }
    const digest = createHash("sha256").update(data).digest("hex");
    if (digest.toLowerCase() !== String(asset.sha256).toLowerCase()) fail(`checksum mismatch for ${id}`);
    const info = webpInfo(data, id);
    if (info.width !== asset.width || info.height !== asset.height) {
      fail(`size mismatch for ${id}: ${info.width}x${info.height} != ${asset.width}x${asset.height}`);
    }
    if (asset.alpha && !info.alpha) fail(`alpha channel missing: ${id}`);
    if (asset.alpha) alphaChecked += 1;
  }

  const files = await listFiles(root);
  const stalePng = files.filter((f) => f.toLowerCase().endsWith(".png"));
  if (stalePng.length > 0) fail(`stale PNG in build output: ${stalePng.join(", ")}`);

  return { dir, assets: assetIds.length, files: files.length, alphaChecked };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const dir = process.argv[2] ?? DEFAULT_DIR;
  try {
    const result = await verifyBuiltWorld(dir);
    console.log(
      `verify-built-world: PASS ${result.assets} assets (${result.alphaChecked} with alpha), ${result.files} files in ${result.dir}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
