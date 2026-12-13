#!/usr/bin/env node
/**
 * Verify a built world bundle (default: dist/world/v1).
 *
 * The bundle may not decide for itself what "complete" means. Expectations come
 * from the handoff manifest in the checkout; the bundle is compared against it.
 * Checks that the build actually shipped what the handoff pack declares:
 * manifest/scene/content present and byte-identical to the handoff, every
 * declared asset present with a matching SHA-256 and decodable WebP header, no
 * unexpected files, and no stale PNG or staging/backup residue.
 *
 * Usage: node scripts/verify-built-world.mjs [builtDir] [--handoff=<dir>]
 */
import { readFile, readdir, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BUILT = "dist/world/v1";
const DEFAULT_HANDOFF = "tuvis-world/05_handoff/v1";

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

/** Relative paths of every regular file under root. */
async function listFiles(root) {
  const found = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) fail(`symlink in bundle: ${relative(root, full)}`);
      if (entry.isDirectory()) await walk(full);
      else found.push(relative(root, full).split(sep).join("/"));
    }
  };
  await walk(root);
  return found.sort();
}

async function readJson(path, label) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    fail(`missing ${label}: ${path}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    fail(`${label} is not valid JSON: ${error.message}`);
  }
}

/**
 * Compare two manifests field by field for the fields that define the pack
 * contract. A divergence names the asset and the field, so the message points
 * at what drifted instead of just "mismatch".
 */
function assertManifestMatches(expected, actual) {
  if (actual.schemaVersion !== expected.schemaVersion) {
    fail(`manifest schemaVersion ${actual.schemaVersion} != handoff ${expected.schemaVersion}`);
  }
  const wantIds = Object.keys(expected.assets ?? {}).sort();
  const gotIds = Object.keys(actual.assets ?? {}).sort();
  const missing = wantIds.filter((id) => !gotIds.includes(id));
  const extra = gotIds.filter((id) => !wantIds.includes(id));
  if (missing.length) fail(`bundle manifest is missing assets: ${missing.join(", ")}`);
  if (extra.length) fail(`bundle manifest has unexpected assets: ${extra.join(", ")}`);

  for (const id of wantIds) {
    const want = expected.assets[id];
    const got = actual.assets[id];
    for (const field of ["path", "sha256", "width", "height", "alpha"]) {
      if (got[field] !== want[field]) {
        fail(`asset ${id} field ${field}: bundle ${JSON.stringify(got[field])} != handoff ${JSON.stringify(want[field])}`);
      }
    }
  }
  for (const field of ["scenePath", "contentPath"]) {
    if (actual[field] !== expected[field]) {
      fail(`manifest ${field}: bundle ${JSON.stringify(actual[field])} != handoff ${JSON.stringify(expected[field])}`);
    }
  }
}

export async function verifyBuiltWorld({
  builtDir = DEFAULT_BUILT,
  handoffDir = DEFAULT_HANDOFF,
} = {}) {
  const built = resolve(builtDir);
  const handoff = resolve(handoffDir);

  // 1. Expectations come from the handoff, never from the bundle.
  const expectedManifestRaw = await readFile(join(handoff, "manifest.json"), "utf8").catch(() =>
    fail(`missing handoff manifest: ${join(handoffDir, "manifest.json")}`),
  );
  const expected = JSON.parse(expectedManifestRaw);
  const assetIds = Object.keys(expected.assets ?? {});
  if (assetIds.length === 0) fail("handoff manifest.assets is empty");

  const actualManifestBuffer = await readFile(join(built, "manifest.json")).catch(() =>
    fail(`missing built manifest: ${join(builtDir, "manifest.json")}`),
  );
  let actual;
  try {
    actual = JSON.parse(actualManifestBuffer.toString("utf8"));
  } catch (error) {
    fail(`built manifest is not valid JSON: ${error.message}`);
  }
  // Field-level diff first for a precise message, then require the whole file to
  // match byte-for-byte: the importer copies it verbatim, so any drift (frames,
  // coreAssets, anchors — anything not in the named fields) is a failure.
  assertManifestMatches(expected, actual);
  if (!actualManifestBuffer.equals(Buffer.from(expectedManifestRaw, "utf8"))) {
    fail("built manifest.json differs from the handoff byte-for-byte");
  }

  // 2. manifest/scene/content must be byte-identical to the handoff.
  for (const rel of [expected.scenePath, expected.contentPath]) {
    const wantBytes = await readFile(join(handoff, rel)).catch(() => fail(`missing handoff ${rel}`));
    const gotBytes = await readFile(join(built, rel)).catch(() => fail(`missing built ${rel}`));
    if (!wantBytes.equals(gotBytes)) fail(`${rel} differs from the handoff`);
    let parsed;
    try {
      parsed = JSON.parse(gotBytes.toString("utf8"));
    } catch (error) {
      fail(`${rel} is not valid JSON: ${error.message}`);
    }
    if (parsed.schemaVersion !== 1) fail(`${rel} schemaVersion must be 1`);
  }

  // 3. Every declared asset is present, hashes correctly and decodes as WebP.
  let alphaChecked = 0;
  for (const id of assetIds) {
    const asset = expected.assets[id];
    if (!asset.path.endsWith(".webp")) fail(`asset ${id} is not WebP: ${asset.path}`);
    const data = await readFile(join(built, asset.path)).catch(() => fail(`missing asset ${id}: ${asset.path}`));
    const digest = createHash("sha256").update(data).digest("hex");
    if (digest.toLowerCase() !== String(asset.sha256).toLowerCase()) fail(`checksum mismatch for ${id}`);
    const info = webpInfo(data, id);
    if (info.width !== asset.width || info.height !== asset.height) {
      fail(`size mismatch for ${id}: ${info.width}x${info.height} != ${asset.width}x${asset.height}`);
    }
    if (asset.alpha && !info.alpha) fail(`alpha channel missing: ${id}`);
    if (asset.alpha) alphaChecked += 1;
  }

  // 4. The bundle must contain exactly the expected files — nothing missing,
  //    nothing extra, no stale PNG, no staging/backup residue.
  const expectedFiles = [
    "manifest.json",
    expected.scenePath,
    expected.contentPath,
    ...assetIds.map((id) => expected.assets[id].path),
  ].sort();
  const actualFiles = await listFiles(built);
  const missingFiles = expectedFiles.filter((file) => !actualFiles.includes(file));
  const extraFiles = actualFiles.filter((file) => !expectedFiles.includes(file));
  if (missingFiles.length) fail(`bundle is missing files: ${missingFiles.join(", ")}`);
  if (extraFiles.length) {
    const residue = extraFiles.filter((f) => f.includes(".stage-") || f.includes(".old-"));
    const stalePng = extraFiles.filter((f) => f.toLowerCase().endsWith(".png"));
    const detail = [
      residue.length ? `staging/backup residue: ${residue.join(", ")}` : "",
      stalePng.length ? `stale PNG: ${stalePng.join(", ")}` : "",
    ].filter(Boolean);
    fail(
      `bundle has unexpected files: ${extraFiles.join(", ")}` +
        (detail.length ? ` (${detail.join("; ")})` : ""),
    );
  }

  // 5. Sibling residue: dist/world may contain a stage/backup dir next to v1.
  //    Those are never legitimate, and listFiles(built) cannot see them.
  const worldDir = dirname(built);
  let siblings;
  try {
    siblings = await readdir(worldDir);
  } catch {
    siblings = [];
  }
  const siblingResidue = siblings.filter(
    (name) =>
      name === "v1.backup" ||
      name.startsWith(".v1.stage-") ||
      name.startsWith("v1.old-") ||
      name.startsWith(".v1.old-"),
  );
  if (siblingResidue.length > 0) {
    fail(
      `staging/backup residue beside the bundle in ${worldDir}: ` +
        siblingResidue.map((n) => join(worldDir, n)).join(", "),
    );
  }

  return { built, handoff, assets: assetIds.length, files: actualFiles.length, alphaChecked };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  const handoffFlag = args.find((arg) => arg.startsWith("--handoff="));
  const positional = args.filter((arg) => arg !== handoffFlag);
  try {
    const builtDir = positional[0] ?? DEFAULT_BUILT;
    const handoffDir = handoffFlag ? handoffFlag.slice("--handoff=".length) : DEFAULT_HANDOFF;
    const result = await verifyBuiltWorld({ builtDir, handoffDir });
    console.log(
      `verify-built-world: PASS ${result.assets} assets (${result.alphaChecked} with alpha), ${result.files} files in ${builtDir}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
