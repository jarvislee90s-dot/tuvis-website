#!/usr/bin/env node
/**
 * Copy the approved Tuvis World handoff pack into public/world/v1.
 *
 * The production entry point takes no target argument: the source is always
 * tuvis-world/05_handoff/v1 and the destination is always public/world/v1,
 * both resolved from this script's checkout. Every asset is path-checked and
 * SHA-256-verified before anything is written, and a non-empty destination is
 * only replaced when this checkout has recorded that it owns it.
 *
 * All staging, backups, the ownership record and the in-progress transaction
 * record live in .world-pack-work/ (outside public/), so an interrupted run can
 * never leave files that Vite would copy into dist.
 */
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Real filesystem, swappable only by tests. */
const fsImpl = { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile };

const SOURCE_REL = "tuvis-world/05_handoff/v1";
const TARGET_REL = "public/world/v1";
/** Bookkeeping lives outside public/ so it can never be copied into a build. */
const WORK_DIR_REL = ".world-pack-work";
const OWNERSHIP_VERSION = 2;
const TRANSACTION_VERSION = 2;

function fail(message) {
  throw new Error(`import-world-pack: ${message}`);
}

/**
 * Test-only fault injection. Tests spawn the real CLI with
 * TUVIS_IMPORT_BREAKPOINT=<name> to die between fs operations and leave the
 * exact on-disk state a real kill would. Absent in normal runs.
 */
const FSCK = process.env.TUVIS_IMPORT_BREAKPOINT ?? "";
async function breakpoint(step) {
  if (FSCK === step) {
    // Simulate an abrupt exit: no cleanup, lock and transaction stay behind.
    process.exit(137);
  }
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
  } catch (error) {
    if (error.code === "ENOENT") return null;
    fail(`cannot inspect ${path}: ${error.code ?? error.message}`);
  }
}

/**
 * Stable identity for a directory instance: the (dev, ino) pair survives a
 * rename on the same filesystem, so it distinguishes "the directory this tool
 * installed" from "a different directory that later appeared at the same path".
 */
function identityOf(info) {
  if (!info) return null;
  return { dev: info.dev, ino: info.ino };
}

function sameIdentity(a, b) {
  return Boolean(a && b && Number.isFinite(a.dev) && Number.isFinite(a.ino) && a.dev === b.dev && a.ino === b.ino);
}

/**
 * Refuse to touch a destination reached through a symlink, a non-directory, or
 * a path that escapes the checkout. Walks every existing component from the
 * checkout root down to the destination, including the final segment: the
 * target itself must be a directory if it exists. Anything other than ENOENT
 * from lstat is an error, never treated as "missing".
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
    if (!info.isDirectory()) fail(`refusing to write through a non-directory: ${current}`);
  }
  // Re-check the target itself so a regular file at public/world/v1 is rejected
  // rather than replaced.
  const targetInfo = await lstatOrNull(targetAbs);
  if (targetInfo && !targetInfo.isDirectory()) {
    fail(`refusing to replace a non-directory target: ${targetAbs}`);
  }
  return identityOf(targetInfo);
}

/**
 * Whether a directory is empty. Only a successful readdir with no entries
 * counts as empty; any failure is surfaced instead of assuming 0.
 */
async function isEmptyDir(fs, dir) {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    fail(`cannot read target directory ${dir}: ${error.code ?? error.message}`);
  }
  return entries.length === 0;
}

function ownershipPath(root) {
  return join(root, WORK_DIR_REL, "ownership.json");
}

function transactionPath(root) {
  return join(root, WORK_DIR_REL, "transaction.json");
}

function lockPath(root) {
  return join(root, WORK_DIR_REL, "lock");
}

/**
 * Read the ownership record. Returns null when absent or malformed; a record is
 * only trusted when its version, target and source all match this checkout.
 * Version 2 binds ownership to a directory instance (dev/ino), not just a path.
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
  if (!record.identity || !Number.isFinite(record.identity.dev) || !Number.isFinite(record.identity.ino)) {
    return null;
  }
  return record;
}

/**
 * Record that this checkout owns the directory instance now at the target. Called
 * after every successful swap, not just the first, so the identity always tracks
 * the directory that is actually installed.
 */
async function writeOwnership(root, identity) {
  if (!identity) fail("cannot record ownership without a directory identity");
  await mkdir(join(root, WORK_DIR_REL), { recursive: true });
  const record = { version: OWNERSHIP_VERSION, target: TARGET_REL, source: SOURCE_REL, identity };
  const path = ownershipPath(root);
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
  await rename(tmp, path);
}

async function readTransaction(root) {
  let record;
  try {
    record = JSON.parse(await readFile(transactionPath(root), "utf8"));
  } catch {
    return null;
  }
  if (!record || typeof record !== "object" || record.version !== TRANSACTION_VERSION) return null;
  if (record.target !== TARGET_REL || record.source !== SOURCE_REL) return null;
  if (typeof record.staging !== "string" || typeof record.backup !== "string") return null;
  if (!["staging", "swapped"].includes(record.phase)) return null;
  return record;
}

async function writeTransaction(root, record) {
  await mkdir(join(root, WORK_DIR_REL), { recursive: true });
  const path = transactionPath(root);
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
  await rename(tmp, path);
}

async function clearTransaction(root) {
  await unlink(transactionPath(root)).catch(() => {});
}

/** Only one importer may mutate the target at a time per checkout. */
async function acquireLock(root) {
  await mkdir(join(root, WORK_DIR_REL), { recursive: true });
  const path = lockPath(root);
  try {
    const handle = await open(path, "wx");
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    await handle.close();
    return async () => {
      await unlink(path).catch(() => {});
    };
  } catch (error) {
    if (error.code === "EEXIST") {
      fail(
        `another import is already running for this checkout (lock: ${relative(root, path)}).\n` +
          `  if no import is actually running, remove that lock file and re-run.`,
      );
    }
    throw error;
  }
}

/**
 * Enforce the ownership rule for a non-empty destination. A first-time
 * generation into a missing/empty target needs no record; anything else must
 * already be recorded as ours, otherwise we refuse rather than delete data we
 * did not create (e.g. a pre-this-PR public/world/v1 or a mistyped path).
 */
/**
 * Enforce the ownership rule for a non-empty destination. A first-time
 * generation into a missing/empty target needs no record; a non-empty target is
 * only replaceable when this checkout owns *this exact directory instance*.
 * A stale record for a different directory that later appeared at the same path
 * does not count as ownership (P1: a swapped-in lookalike directory must not be
 * deleted on the strength of the old path-based record).
 */
async function assertTargetClaimable(root, targetAbs, fs) {
  const info = await lstatOrNull(targetAbs);
  if (!info) return { firstWrite: true, identity: null };
  if (!info.isDirectory()) fail(`refusing to replace a non-directory target: ${targetAbs}`);
  if (await isEmptyDir(fs, targetAbs)) return { firstWrite: true, identity: identityOf(info) };

  const record = await readOwnership(root);
  if (record && sameIdentity(record.identity, identityOf(info))) {
    return { firstWrite: false, identity: identityOf(info) };
  }

  const reason = record
    ? "its ownership record belongs to a different directory (the target was replaced)"
    : "this checkout has no ownership record for it";
  fail(
    `refusing to replace a non-empty destination: ${reason}: ${relative(root, targetAbs)}\n` +
      `  move it aside (e.g. mv ${TARGET_REL} ${TARGET_REL}.backup) and re-run, ` +
      `or delete it if you are sure it is a stale generated copy.`,
  );
}

/** Staging/backup must sit on the same filesystem as the target to be renamed. */
async function assertSameFilesystem(root, workDir, targetAbs) {
  // The target's parent may not exist yet on a cold checkout; create it so the
  // device comparison is meaningful, then keep it (public/world is legitimate).
  await mkdir(dirname(targetAbs), { recursive: true });
  const targetParent = await stat(dirname(targetAbs));
  const workStat = await stat(workDir);
  if (targetParent.dev !== workStat.dev) {
    fail(
      `staging area ${relative(root, workDir)} is on a different filesystem from ${relative(root, targetAbs)};\n` +
        `  refusing to fall back to a copy-over-in-place swap. Keep both inside the checkout.`,
    );
  }
}

/**
 * Recover from a transaction left behind by an interrupted run, before starting
 * a new one.
 *
 * State is decided from the actual directory identities on disk, not from the
 * recorded phase, because the process can die between any two fs calls:
 *   - target missing + a complete backup of this transaction  -> restore it;
 *   - target is still the original (recorded) instance        -> keep it, drop
 *     only this transaction's staging;
 *   - target is the instance this run installed (recorded)    -> the new pack is
 *     in place; write ownership for it and clean up this run's backup/staging.
 * Anything else (unknown identities) stops with the paths and keeps the
 * evidence — never deletes files it cannot attribute.
 */
async function recoverInterrupted(root) {
  const record = await readTransaction(root);
  if (!record) return;

  const stagingAbs = join(root, record.staging);
  const backupAbs = join(root, record.backup);
  const targetAbs = join(root, TARGET_REL);

  // Only paths this transaction named, inside our own work dir, are touched.
  for (const [label, abs] of [["staging", stagingAbs], ["backup", backupAbs]]) {
    if (!abs.startsWith(join(root, WORK_DIR_REL) + sep)) {
      fail(`transaction ${label} path escapes the work directory: ${abs}`);
    }
  }

  const targetInfo = await lstatOrNull(targetAbs);
  const targetIdentity = identityOf(targetInfo);
  const backupInfo = await lstatOrNull(backupAbs);
  const stagingInfo = await lstatOrNull(stagingAbs);

  // 1. Target vanished: restore the old pack if this transaction kept one.
  if (!targetInfo) {
    if (backupInfo) {
      await rename(backupAbs, targetAbs);
      await rm(stagingAbs, { recursive: true, force: true });
      await clearTransaction(root);
      return;
    }
    // Cold first generation with no old target: only drop our own staging.
    if (stagingInfo) {
      await rm(stagingAbs, { recursive: true, force: true });
      await clearTransaction(root);
      return;
    }
    fail(
      `interrupted import left no target and nothing to recover (${TARGET_REL});\n` +
        `  inspect ${relative(root, transactionPath(root))} and ${WORK_DIR_REL}/.`,
    );
  }

  // 2. Target is the instance this run installed: the swap completed. Record
  //    ownership for it (covers "swapped but ownership not yet written") and
  //    clear this run's scratch files.
  if (record.installed && sameIdentity(record.installed, targetIdentity)) {
    await writeOwnership(root, targetIdentity);
    await rm(backupAbs, { recursive: true, force: true });
    await rm(stagingAbs, { recursive: true, force: true });
    await clearTransaction(root);
    return;
  }

  // 3. Target is still the original instance (swap not done): keep it.
  if (record.previous === null || sameIdentity(record.previous, targetIdentity)) {
    await rm(stagingAbs, { recursive: true, force: true });
    await clearTransaction(root);
    return;
  }

  fail(
    `interrupted import left a target this checkout cannot attribute: ${relative(root, targetAbs)}\n` +
      `  transaction: ${relative(root, transactionPath(root))} (phase ${record.phase})\n` +
      `  move ${TARGET_REL} aside after confirming it is safe, then re-run. Evidence is kept.`,
  );
}

/**
 * Refuse to continue when legacy residue from an older importer sits in
 * public/world/ (older versions staged there). These are not ours to delete
 * silently, so list them and stop.
 */
async function assertNoLegacyPublicResidue(root) {
  const worldDir = join(root, "public/world");
  let entries;
  try {
    entries = await readdir(worldDir);
  } catch {
    return;
  }
  const residue = entries.filter(
    (name) => name.startsWith(".v1.stage-") || name.startsWith("v1.old-") || name.startsWith(".v1.old-"),
  );
  if (residue.length > 0) {
    const paths = residue.map((name) => relative(root, join(worldDir, name))).join("\n  ");
    fail(
      `legacy World staging/backup directories found in public/world:\n  ${paths}\n` +
        `  these are not owned by this importer; move them out of public/ (so they never reach dist) and re-run.`,
    );
  }
}

/**
 * Validate the whole pack and copy it into public/world/v1 using a staging
 * directory, then swap it in. `repoRoot` exists only so tests can point at a
 * temporary checkout; the destination is never caller-selectable.
 */
/**
 * Validate the whole pack and copy it into public/world/v1 using a staging
 * directory, then swap it in. `repoRoot` exists only so tests can point at a
 * temporary checkout; the destination is never caller-selectable. `fs` exists
 * only so tests can inject a failing readdir/stat without relying on the host
 * filesystem's permission enforcement; production always uses node:fs/promises.
 */
export async function copyWorldPack({ repoRoot = checkoutRootFromScript(), fs = fsImpl } = {}) {
  const root = resolve(repoRoot);
  const source = join(root, SOURCE_REL);
  const target = join(root, TARGET_REL);
  const workDir = join(root, WORK_DIR_REL);

  await assertRealTargetChain(root, target);
  await assertNoLegacyPublicResidue(root);

  const release = await acquireLock(root);
  try {
    await recoverInterrupted(root);
    const claim = await assertTargetClaimable(root, target, fs);
    await mkdir(workDir, { recursive: true });
    await assertSameFilesystem(root, workDir, target);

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

    // Everything validated. Stage inside .world-pack-work (never public/).
    const stamp = `${process.pid}-${Date.now()}`;
    const stagingRel = join(WORK_DIR_REL, `stage-${stamp}`);
    const backupRel = join(WORK_DIR_REL, `backup-${stamp}`);
    const stagingAbs = join(root, stagingRel);
    const backupAbs = join(root, backupRel);
    const written = [];
    try {
      // Write a recoverable record up front: which instance we are about to
      // replace (or null on a cold first run) and the staging/backup paths this
      // transaction owns. If the process dies at any later point, recovery can
      // attribute what it finds on disk to this transaction.
      const previousIdentity = claim.firstWrite ? null : claim.identity;
      await writeTransaction(root, {
        version: TRANSACTION_VERSION,
        id: stamp,
        target: TARGET_REL,
        source: SOURCE_REL,
        staging: relative(root, stagingAbs),
        backup: relative(root, backupAbs),
        phase: "staging",
        previous: previousIdentity,
        installed: null,
      });

      for (const entry of copies) {
        const destination = join(stagingAbs, entry.relative);
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(entry.absolute, destination);
        written.push(entry.relative);
      }
      await breakpoint("staged");

      // Re-check identity right before the swap: if the directory at the target
      // changed since we claimed it, stop instead of replacing foreign data.
      const liveInfo = await lstatOrNull(target);
      const liveIdentity = identityOf(liveInfo);
      if (!claim.firstWrite && !sameIdentity(claim.identity, liveIdentity)) {
        fail(
          `the destination changed while the import was running: ${relative(root, target)}\n` +
            `  refusing to replace it; re-run after confirming nothing else wrote there.`,
        );
      }

      await swapIn(root, {
        target,
        stagingAbs,
        backupAbs,
        transaction: async () => {
          // Record the installed instance so recovery after this point can tell
          // "the swap completed" from "the swap never happened".
          await writeTransaction(root, {
            version: TRANSACTION_VERSION,
            id: stamp,
            target: TARGET_REL,
            source: SOURCE_REL,
            staging: relative(root, stagingAbs),
            backup: relative(root, backupAbs),
            phase: "swapped",
            previous: previousIdentity,
            installed: identityOf(await lstatOrNull(target)),
          });
        },
      });
      await breakpoint("swapped");
      // Every successful swap refreshes ownership to the newly installed
      // directory instance, so a later same-path lookalike is not mistaken for it.
      await writeOwnership(root, identityOf(await lstatOrNull(target)));
      await clearTransaction(root);
    } catch (error) {
      // Best-effort: put the old pack back and drop our staging.
      const backupExists = (await lstatOrNull(backupAbs)) !== null;
      const targetExists = (await lstatOrNull(target)) !== null;
      if (!targetExists && backupExists) await rename(backupAbs, target).catch(() => {});
      await rm(stagingAbs, { recursive: true, force: true }).catch(() => {});
      await clearTransaction(root).catch(() => {});
      throw error;
    }

    return { manifest, target, written };
  } finally {
    await release();
  }
}

/**
 * Move the current target aside, move the prepared staging into place, then
 * drop the backup. Two renames; the transaction record marks each phase so an
 * interrupted run can be recovered.
 */
async function swapIn(root, { target, stagingAbs, backupAbs, transaction }) {
  const hadTarget = (await lstatOrNull(target)) !== null;
  if (hadTarget) await rename(target, backupAbs);
  try {
    await rename(stagingAbs, target);
  } catch (error) {
    if (hadTarget) await rename(backupAbs, target);
    throw error;
  }
  await transaction();
  if (hadTarget) await rm(backupAbs, { recursive: true, force: true });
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
