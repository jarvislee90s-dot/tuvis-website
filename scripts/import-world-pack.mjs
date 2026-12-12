#!/usr/bin/env node
/**
 * Copy the approved Tuvis World handoff pack into public/world/v1.
 *
 * The production entry point takes no target argument: the source is always
 * tuvis-world/05_handoff/v1 and the destination is always public/world/v1,
 * both resolved from this script's checkout. Every asset is path-checked and
 * SHA-256-verified before anything is written, and a non-empty destination is
 * only replaced when this checkout has recorded that it owns it.
 */
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_REL = "tuvis-world/05_handoff/v1";
const TARGET_REL = "public/world/v1";
/** Bookkeeping lives outside public/ so it can never be copied into a build. */
const WORK_DIR_REL = ".world-pack-work";
const OWNERSHIP_VERSION = 1;

function fail(message) {
  throw new Error(`import-world-pack: ${message}`);
}

function assertSafeRelativePath(value, label) {
  if (typeof value !== "string" || value.length === 0) fail(`${label} must be a non-empty string`);
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value)) fail(`${label} must be relative: ${value}`);
  if (value.split(/[\\/]/).includes("..")) fail(`${label} must stay inside the pack: ${value}`);
  return value;
}

async function sha256File(file) {
  const buffer = await readFile(file);
  return createHash("sha256").update(buffer).digest("hex");
}

async function readJsonFile(file, label) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    fail(`cannot read ${label}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    fail(`${label} is not valid JSON: ${error.message}`);
  }
}

async function assertInside(root, file, label) {
  const resolvedRoot = await realpath(root);
  let resolvedFile;
  try {
    resolvedFile = await realpath(file);
  } catch (error) {
    fail(`${label} is missing: ${error.message}`);
  }
  const rel = relative(resolvedRoot, resolvedFile);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    fail(`${label} resolves outside the pack: ${file}`);
  }
  return resolvedFile;
}

/** The checkout root is derived from this script, never from the caller's cwd. */
export function checkoutRootFromScript(scriptUrl = import.meta.url) {
  return resolve(dirname(fileURLToPath(scriptUrl)), "..");
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

/**
 * Refuse to touch a destination reached through a symlink, a non-directory, or
 * a path that escapes the checkout. Walks every existing component from the
 * checkout root down to the destination.
 */
async function assertRealTargetChain(root, targetAbs) {
  const rel = relative(root, targetAbs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    fail(`target must stay inside the checkout: ${targetAbs}`);
  }
  let current = root;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    const info = await lstatOrNull(current);
    if (!info) break; // missing tail is fine; it will be created
    if (info.isSymbolicLink()) fail(`refusing to write through a symlink: ${current}`);
    if (current !== targetAbs && !info.isDirectory()) {
      fail(`refusing to write through a non-directory: ${current}`);
    }
  }
}

/** Count entries in a directory; 0 for a missing directory. */
async function entryCount(dir) {
  try {
    return (await readdir(dir)).length;
  } catch {
    return 0;
  }
}

function ownershipPath(root) {
  return join(root, WORK_DIR_REL, "ownership.json");
}

/**
 * Read the ownership record. Returns null when absent or malformed; a record is
 * only trusted when its version, target and source all match this checkout.
 */
async function readOwnership(root) {
  let record;
  try {
    record = JSON.parse(await readFile(ownershipPath(root), "utf8"));
  } catch {
    return null;
  }
  if (!record || typeof record !== "object") return null;
  if (record.version !== OWNERSHIP_VERSION) return null;
  if (record.target !== TARGET_REL || record.source !== SOURCE_REL) return null;
  return record;
}

async function writeOwnership(root) {
  const dir = join(root, WORK_DIR_REL);
  await mkdir(dir, { recursive: true });
  const record = { version: OWNERSHIP_VERSION, target: TARGET_REL, source: SOURCE_REL };
  const path = ownershipPath(root);
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
  await rename(tmp, path);
}

/**
 * Enforce the ownership rule for a non-empty destination. A first-time
 * generation into a missing/empty target needs no record; anything else must
 * already be recorded as ours, otherwise we refuse rather than delete data we
 * did not create (e.g. a pre-this-PR public/world/v1 or a mistyped path).
 */
async function assertTargetClaimable(root, targetAbs) {
  const exists = (await lstatOrNull(targetAbs)) !== null;
  if (!exists) return { firstWrite: true };
  const count = await entryCount(targetAbs);
  if (count === 0) return { firstWrite: true };

  const record = await readOwnership(root);
  if (record) return { firstWrite: false };

  fail(
    `refusing to replace a non-empty destination that this checkout does not own: ${relative(root, targetAbs)}\n` +
      `  move it aside (e.g. mv ${TARGET_REL} ${TARGET_REL}.backup) and re-run, ` +
      `or delete it if you are sure it is a stale generated copy.`,
  );
}

/**
 * Validate the whole pack and copy it into public/world/v1 using a staging
 * directory, then swap it in. `repoRoot` exists only so tests can point at a
 * temporary checkout; the destination is never caller-selectable.
 */
export async function copyWorldPack({ repoRoot = checkoutRootFromScript() } = {}) {
  const root = resolve(repoRoot);
  const source = join(root, SOURCE_REL);
  const target = join(root, TARGET_REL);

  await assertRealTargetChain(root, target);
  const claim = await assertTargetClaimable(root, target);

  const manifestPath = join(source, "manifest.json");
  const manifest = await readJsonFile(manifestPath, "manifest.json");

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) fail("manifest must be an object");
  if (manifest.schemaVersion !== 1) fail(`manifest schemaVersion must be 1, got ${manifest.schemaVersion}`);
  if (!manifest.assets || typeof manifest.assets !== "object" || Array.isArray(manifest.assets)) {
    fail("manifest.assets must be an object");
  }
  const assetIds = Object.keys(manifest.assets);
  if (assetIds.length === 0) fail("manifest.assets must not be empty");

  const manifestRelative = assertSafeRelativePath(manifest.contentPath, "manifest.contentPath");
  const sceneRelative = assertSafeRelativePath(manifest.scenePath, "manifest.scenePath");

  const scene = await readJsonFile(
    await assertInside(source, join(source, sceneRelative), "scene.json"),
    "scene.json",
  );
  const content = await readJsonFile(
    await assertInside(source, join(source, manifestRelative), "content"),
    "content",
  );
  if (scene?.schemaVersion !== 1) fail("scene schemaVersion must be 1");
  if (content?.schemaVersion !== 1) fail("content schemaVersion must be 1");

  const copies = [
    { relative: "manifest.json", absolute: await assertInside(source, manifestPath, "manifest.json") },
    { relative: sceneRelative, absolute: await assertInside(source, join(source, sceneRelative), "scene.json") },
    {
      relative: manifestRelative,
      absolute: await assertInside(source, join(source, manifestRelative), "content"),
    },
  ];

  for (const id of assetIds) {
    const asset = manifest.assets[id];
    if (!asset || typeof asset !== "object") fail(`manifest.assets.${id} must be an object`);
    const relativePath = assertSafeRelativePath(asset.path, `manifest.assets.${id}.path`);
    if (typeof asset.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(asset.sha256)) {
      fail(`manifest.assets.${id}.sha256 must be a SHA-256 hex digest`);
    }
    const absolute = await assertInside(source, join(source, relativePath), `manifest.assets.${id}`);
    const digest = await sha256File(absolute);
    if (digest.toLowerCase() !== asset.sha256.toLowerCase()) {
      fail(`checksum mismatch for ${relativePath}: expected ${asset.sha256}, got ${digest}`);
    }
    copies.push({ relative: relativePath, absolute });
  }

  // Everything validated. Stage beside the target, swap in, then clean up.
  const staging = join(dirname(target), `.${basename(target)}.stage-${process.pid}-${Date.now()}`);
  const written = [];
  try {
    for (const entry of copies) {
      const destination = join(staging, entry.relative);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(entry.absolute, destination);
      written.push(entry.relative);
    }
    await replaceDir(staging, target);
    if (claim.firstWrite) await writeOwnership(root);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  return { manifest, target, written };
}

/** Swap a fully prepared directory into `target`, removing whatever was there. */
async function replaceDir(staging, target) {
  const backup = `${target}.old-${process.pid}-${Date.now()}`;
  const hadTarget = (await lstatOrNull(target)) !== null;
  if (hadTarget) await rename(target, backup);
  try {
    await rename(staging, target);
  } catch (error) {
    if (hadTarget) await rename(backup, target);
    throw error;
  }
  if (hadTarget) await rm(backup, { recursive: true, force: true });
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  // Only a repository root may be injected (for tests); production passes none.
  const args = process.argv.slice(2);
  const rootFlag = args.find((arg) => arg.startsWith("--repo-root="));
  const stray = args.filter((arg) => arg !== rootFlag);
  try {
    if (stray.length > 0) {
      fail(
        `the pack is always written to ${TARGET_REL}; this command takes no target/path arguments ` +
          `(got: ${stray.join(" ")}). Only --repo-root=<dir> is accepted for tests.`,
      );
    }
    const repoRoot = rootFlag ? resolve(rootFlag.slice("--repo-root=".length)) : checkoutRootFromScript();
    const result = await copyWorldPack({ repoRoot });
    console.log(
      `import-world-pack: copied ${result.written.length} files to ${relative(process.cwd(), result.target)}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

export { SOURCE_REL, TARGET_REL };
