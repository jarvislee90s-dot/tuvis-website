#!/usr/bin/env node
/**
 * Copy the approved Tuvis World handoff pack into public/world/v1.
 *
 * The production entry point takes no target argument: the source is always
 * tuvis-world/05_handoff/v1 and the destination is always public/world/v1,
 * both resolved from this script's checkout. Every asset is path-checked and
 * SHA-256-verified before anything is written.
 *
 * Transaction shape (all scratch state lives in .world-pack-work/, outside
 * public/, so an interrupted run can never leak files into dist):
 *
 *   1. claim   — inspect the target once under the lock; classify as
 *                absent / empty / owned, recording the directory identity.
 *   2. stage   — copy every file into .world-pack-work/stage-<id>; take its
 *                identity and per-file digests.
 *   3. recheck — inspect the target AGAIN right before touching it; it must
 *                still match the claim. A file that appeared while staging is
 *                therefore never deleted.
 *   4. record  — write the transaction (staged identity + digests + previous
 *                state) BEFORE any rename. Recovery never depends on what
 *                happens after this point.
 *   5. swap    — only an owned target is renamed to backup; an empty target is
 *                removed with non-recursive rmdir; an absent target has nothing
 *                to remove. Never rm -rf a directory we did not claim.
 *   6. commit  — write ownership for the new instance atomically; only then
 *                delete the backup and clear the transaction.
 *
 * Recovery decides from on-disk identities, never from a phase flag, so it is
 * correct even if the process dies between any two syscalls.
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
  rmdir,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Real filesystem, swappable only by tests. */
const fsImpl = { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, rm, stat, unlink, writeFile };

const SOURCE_REL = "tuvis-world/05_handoff/v1";
const TARGET_REL = "public/world/v1";
const WORK_DIR_REL = ".world-pack-work";
const OWNERSHIP_VERSION = 2;
const TRANSACTION_VERSION = 3;

function fail(message) {
  throw new Error(`import-world-pack: ${message}`);
}

/**
 * Test-only fault injection: spawn the real CLI with TUVIS_IMPORT_BREAKPOINT to
 * die at a named point with the exact on-disk state a real kill would leave.
 * Production never sets it.
 */
const BREAKPOINTS = new Set(
  (process.env.TUVIS_IMPORT_BREAKPOINT ?? "").split(",").map((s) => s.trim()).filter(Boolean),
);
function maybeDie(step) {
  if (BREAKPOINTS.has(step)) process.exit(137);
}
function maybeFail(step, message) {
  if (BREAKPOINTS.has(`fail:${step}`)) throw new Error(message ?? `injected failure: ${step}`);
}

function assertSafeRelativePath(value, label) {
  if (typeof value !== "string" || value.length === 0) fail(`${label} must be a non-empty string`);
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value)) fail(`${label} must be relative: ${value}`);
  if (value.split(/[\\/]/).includes("..")) fail(`${label} must stay inside the pack: ${value}`);
  return value;
}

async function sha256File(fs, file) {
  const buffer = await fs.readFile(file);
  return createHash("sha256").update(buffer).digest("hex");
}

async function readJsonFile(fs, file, label) {
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    fail(`cannot read ${label}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    fail(`${label} is not valid JSON: ${error.message}`);
  }
}

async function assertInside(fs, root, file, label) {
  const resolvedRoot = await fs.realpath(root);
  let resolvedFile;
  try {
    resolvedFile = await fs.realpath(file);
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

async function lstatOrNull(fs, path) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    fail(`cannot inspect ${path}: ${error.code ?? error.message}`);
  }
}

/**
 * Identity of a directory instance across a same-filesystem rename.
 *
 * dev/ino alone is not enough: a delete-then-recreate (or an overlay filesystem
 * that recycles inode numbers) can hand a different directory the same ino, and
 * then a stale record would claim it. birthtime survives rename and changes on
 * recreate, so use it when the platform exposes a real value; fall back to
 * dev/ino only where birthtime is unavailable (reported as 0).
 */
function identityOf(info) {
  if (!info) return null;
  const birth = info.birthtimeMs;
  return {
    dev: info.dev,
    ino: info.ino,
    birthtimeMs: Number.isFinite(birth) && birth > 0 ? birth : null,
  };
}

function sameIdentity(a, b) {
  if (!a || !b) return false;
  if (!Number.isFinite(a.dev) || !Number.isFinite(a.ino)) return false;
  if (a.dev !== b.dev || a.ino !== b.ino) return false;
  // If either side has a real birthtime, they must agree.
  if (a.birthtimeMs != null && b.birthtimeMs != null) return a.birthtimeMs === b.birthtimeMs;
  return true;
}

/**
 * Reject a destination reached through a symlink or a non-directory, and any
 * path escaping the checkout. Every existing component is inspected, including
 * the final one.
 */
async function assertTargetPath(root, targetAbs, fs) {
  const rel = relative(root, targetAbs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    fail(`target must stay inside the checkout: ${targetAbs}`);
  }
  let current = root;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    const info = await lstatOrNull(fs, current);
    if (!info) break;
    if (info.isSymbolicLink()) fail(`refusing to write through a symlink: ${current}`);
    if (!info.isDirectory()) fail(`refusing to write through a non-directory: ${current}`);
  }
  const targetInfo = await lstatOrNull(fs, targetAbs);
  if (targetInfo && !targetInfo.isDirectory()) {
    fail(`refusing to replace a non-directory target: ${targetAbs}`);
  }
}

/** True only when readdir succeeds and returns nothing. Failures are surfaced. */
async function isEmptyDir(fs, dir) {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    fail(`cannot read target directory ${dir}: ${error.code ?? error.message}`);
  }
  return entries.length === 0;
}

/**
 * Classify the target. `state` is:
 *   absent — nothing at the path;
 *   empty  — a directory with no entries (identity recorded);
 *   owned  — a non-empty directory whose instance matches the ownership record.
 * Anything else is refused. Nothing is deleted here.
 */
async function classifyTarget(root, targetAbs, fs) {
  const info = await lstatOrNull(fs, targetAbs);
  if (!info) return { state: "absent", identity: null };
  if (!info.isDirectory()) fail(`refusing to replace a non-directory target: ${targetAbs}`);
  const identity = identityOf(info);
  if (await isEmptyDir(fs, targetAbs)) return { state: "empty", identity };

  const record = await readOwnership(fs, root);
  if (record && sameIdentity(record.identity, identity)) return { state: "owned", identity };

  const reason = record
    ? "its ownership record belongs to a different directory (the target was replaced)"
    : "this checkout has no ownership record for it";
  fail(
    `refusing to replace a non-empty destination: ${reason}: ${relative(root, targetAbs)}\n` +
      `  if you are sure it is a stale generated copy, move it OUTSIDE public/ ` +
      `(e.g. mv ${TARGET_REL} ../world-v1.backup) and re-run. Do not leave it under public/.`,
  );
}

/**
 * The state captured at claim time must still hold right before the swap.
 * Anything that appeared, emptied or changed in between aborts — a check taken
 * earlier cannot authorise deleting content written later.
 */
function assertClaimStillHolds(claim, live) {
  if (claim.state === "absent") {
    if (live.state !== "absent") {
      fail(
        `the destination appeared while the pack was being staged (${TARGET_REL});` +
          ` refusing to replace it. Re-run after confirming nothing else wrote there.`,
      );
    }
    return;
  }
  if (claim.state === "empty") {
    if (live.state !== "empty" || !sameIdentity(claim.identity, live.identity)) {
      fail(
        `the destination changed while the pack was being staged (${TARGET_REL});` +
          ` refusing to replace it. Re-run after confirming nothing else wrote there.`,
      );
    }
    return;
  }
  if (live.state === "absent") {
    fail(
      `the owned destination disappeared while the pack was being staged (${TARGET_REL});` +
        ` refusing to continue. Re-run to regenerate.`,
    );
  }
  if (!sameIdentity(claim.identity, live.identity)) {
    fail(
      `the destination was replaced while the pack was being staged (${TARGET_REL});` +
        ` refusing to replace it. Re-run after confirming nothing else wrote there.`,
    );
  }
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

async function readOwnership(fs, root) {
  let record;
  try {
    record = JSON.parse(await fs.readFile(ownershipPath(root), "utf8"));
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

async function writeJsonAtomic(fs, path, record) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
  await fs.rename(tmp, path);
}

async function writeOwnership(fs, root, identity) {
  if (!identity) fail("cannot record ownership without a directory identity");
  maybeFail("ownership", "injected ownership write failure");
  await fs.mkdir(join(root, WORK_DIR_REL), { recursive: true });
  await writeJsonAtomic(fs, ownershipPath(root), {
    version: OWNERSHIP_VERSION,
    target: TARGET_REL,
    source: SOURCE_REL,
    identity,
  });
}

async function readTransaction(fs, root) {
  let raw;
  try {
    raw = await fs.readFile(transactionPath(root), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    fail(`cannot read transaction: ${error.code ?? error.message}`);
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch (error) {
    fail(`transaction log is not valid JSON: ${error.message}; refusing to treat it as no transaction`);
  }
  if (!record || typeof record !== "object") return null;
  if (record.version !== TRANSACTION_VERSION) return null;
  if (record.target !== TARGET_REL || record.source !== SOURCE_REL) return null;
  for (const key of ["staging", "backup"]) {
    if (typeof record[key] !== "string" || !record[key].startsWith(`${WORK_DIR_REL}/`)) return null;
    if (record[key].split("/").includes("..")) return null;
  }
  return record;
}

async function writeTransaction(fs, root, record) {
  await fs.mkdir(join(root, WORK_DIR_REL), { recursive: true });
  await writeJsonAtomic(fs, transactionPath(root), record);
}

async function clearTransaction(fs, root) {
  await fs.unlink(transactionPath(root)).catch(() => {});
}

/** Only one importer may mutate the target at a time per checkout. */
async function acquireLock(fs, root) {
  await fs.mkdir(join(root, WORK_DIR_REL), { recursive: true });
  const path = lockPath(root);
  try {
    const handle = await fs.open(path, "wx");
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    await handle.close();
    return async () => {
      await fs.unlink(path).catch(() => {});
    };
  } catch (error) {
    if (error.code === "EEXIST") {
      fail(
        `another import is already running for this checkout (lock: ${relative(root, path)}).\n` +
          `  after confirming no import is running (no matching node process), remove only that lock file and re-run.`,
      );
    }
    throw error;
  }
}

/** Staging/backup must share a filesystem with the target to use rename. */
async function assertSameFilesystem(fs, root, workDir, targetAbs) {
  await fs.mkdir(dirname(targetAbs), { recursive: true });
  const parent = await fs.stat(dirname(targetAbs));
  const work = await fs.stat(workDir);
  if (parent.dev !== work.dev) {
    fail(
      `staging area ${relative(root, workDir)} is on a different filesystem from ${relative(root, targetAbs)};\n` +
        `  refusing to fall back to a copy-over-in-place swap.`,
    );
  }
}

/** Verify a directory still holds the expected files with the expected digests. */
async function verifyStaged(fs, dirAbs, files) {
  if (!Array.isArray(files) || files.length === 0) fail("transaction is missing the staged file list");
  for (const { path, sha256 } of files) {
    let data;
    try {
      data = await fs.readFile(join(dirAbs, path));
    } catch {
      fail(`staged file missing: ${path}`);
    }
    const digest = createHash("sha256").update(data).digest("hex");
    if (digest !== sha256) fail(`staged file checksum mismatch: ${path}`);
  }
}

/**
 * Assert that whatever sits at `backupAbs` is still the directory this
 * transaction moved there. Ownership is proven by the recorded previous
 * identity, not by the path name or by the contents looking similar: another
 * process can swap a different directory in at the same path.
 *
 * Returns the backup's identity when it matches, or `null` when there is no
 * backup at all (a legitimate state for a cold first run). A backup that exists
 * but does not match stops the run and keeps the evidence.
 */
async function requireOwnedBackup(fs, root, backupAbs, previous, context) {
  const info = await lstatOrNull(fs, backupAbs);
  if (!info) return null; // no backup is fine; caller decides what that means
  if (!info.isDirectory()) {
    fail(`refusing to touch a non-directory backup (${context}): ${relative(root, backupAbs)}`);
  }
  const identity = identityOf(info);
  if (!previous || previous.state !== "owned" || !sameIdentity(previous.identity, identity)) {
    fail(
      `a backup at ${relative(root, backupAbs)} is not the directory this transaction recorded (${context});\n` +
        `  expected identity ${JSON.stringify(previous?.identity ?? null)}, found ${JSON.stringify(identity)}.\n` +
        `  stopping and keeping the transaction and the foreign directory in place.`,
    );
  }
  return identity;
}

/**
 * Assert that the directory now at the target is the instance this run staged.
 * Commit must record ownership only for what it actually installed; if the path
 * was swapped after the rename, the live directory is foreign and must not be
 * adopted. Returns the matched identity.
 */
async function requireInstalledTarget(fs, root, targetAbs, stagedIdentity, context) {
  const info = await lstatOrNull(fs, targetAbs);
  if (!info) {
    fail(`the installed target vanished (${context}): ${relative(root, targetAbs)}`);
  }
  if (!info.isDirectory()) {
    fail(`refusing to record ownership for a non-directory target (${context}): ${relative(root, targetAbs)}`);
  }
  const identity = identityOf(info);
  if (!sameIdentity(stagedIdentity, identity)) {
    fail(
      `the target is not the staged directory this run installed (${context}): ${relative(root, targetAbs)}\n` +
        `  expected identity ${JSON.stringify(stagedIdentity)}, found ${JSON.stringify(identity)}.\n` +
        `  stopping without writing ownership; the transaction and the foreign directory are kept.`,
    );
  }
  return identity;
}

/**
 * Recover a transaction left by an interrupted run. Everything is decided from
 * on-disk identities; the recorded `phase` is only used to explain errors.
 */
async function recoverInterrupted(root, fs, hooks = {}) {
  const record = await readTransaction(fs, root);
  if (!record) return;

  const stagingAbs = join(root, record.staging);
  const backupAbs = join(root, record.backup);
  const targetAbs = join(root, TARGET_REL);

  const targetInfo = await lstatOrNull(fs, targetAbs);
  const targetIdentity = identityOf(targetInfo);
  const stagingInfo = await lstatOrNull(fs, stagingAbs);
  const backupInfo = await lstatOrNull(fs, backupAbs);
  const previous = record.previous ?? { state: "absent", identity: null };

  const targetIsStaged = targetIdentity && sameIdentity(record.stagedIdentity, targetIdentity);
  const targetIsPrevious =
    targetInfo && previous.state !== "absent" && sameIdentity(previous.identity, targetIdentity);

  // A. The swap landed on the recorded staged instance: verify + commit it.
  if (targetIsStaged) {
    await verifyStaged(fs, targetAbs, record.stagedFiles);
    // Confirm any backup is still ours BEFORE writing ownership or deleting it.
    if (backupInfo) await requireOwnedBackup(fs, root, backupAbs, previous, "before commit");
    if (typeof hooks.beforeRecoveryOwnershipWrite === "function") await hooks.beforeRecoveryOwnershipWrite();
    await writeOwnership(fs, root, targetIdentity);
    if (backupInfo) {
      // Re-check immediately before deleting: the backup may have been swapped
      // while ownership was being written. A mismatch stops and keeps evidence.
      await requireOwnedBackup(fs, root, backupAbs, previous, "before deleting backup after commit");
      await fs.rm(backupAbs, { recursive: true, force: true });
    }
    if (stagingInfo) await fs.rm(stagingAbs, { recursive: true, force: true });
    await clearTransaction(fs, root);
    return;
  }

  // B. The target is gone: restore the previous state if we can prove it.
  if (!targetInfo) {
    if (backupInfo && previous.state === "owned") {
      // Only restore a backup that is still the recorded previous instance.
      await requireOwnedBackup(fs, root, backupAbs, previous, "restore previous pack");
      await fs.rename(backupAbs, targetAbs);
      if (stagingInfo) await fs.rm(stagingAbs, { recursive: true, force: true });
      await clearTransaction(fs, root);
      return;
    }
    if (previous.state === "absent") {
      if (stagingInfo) await fs.rm(stagingAbs, { recursive: true, force: true });
      await clearTransaction(fs, root);
      return;
    }
    if (previous.state === "empty") {
      if (stagingInfo) await fs.rm(stagingAbs, { recursive: true, force: true });
      await fs.mkdir(targetAbs, { recursive: true });
      await clearTransaction(fs, root);
      return;
    }
    fail(
      `interrupted import left no target and nothing attributable (${TARGET_REL});\n` +
        `  inspect ${relative(root, transactionPath(root))} and ${WORK_DIR_REL}/. Evidence kept.`,
    );
  }

  // C. The target is still the previous instance: keep it, drop our staging.
  if (targetIsPrevious) {
    if (stagingInfo) await fs.rm(stagingAbs, { recursive: true, force: true });
    await clearTransaction(fs, root);
    return;
  }

  // D. Anything else cannot be attributed.
  fail(
    `interrupted import left a target this checkout cannot attribute: ${relative(root, targetAbs)}\n` +
      `  transaction: ${relative(root, transactionPath(root))} (phase ${record.phase})\n` +
      `  inspect ${WORK_DIR_REL}/, then move ${TARGET_REL} aside after confirming it is safe. Evidence kept.`,
  );
}

/**
 * Refuse to continue when leftovers from an older importer sit under public/.
 * Includes the `v1.backup` name an earlier message suggested; never deleted
 * automatically because it may be the only copy.
 */
async function assertNoLegacyPublicResidue(fs, root) {
  const worldDir = join(root, "public/world");
  let entries;
  try {
    entries = await fs.readdir(worldDir);
  } catch (error) {
    if (error.code === "ENOENT") return;
    fail(`cannot scan ${relative(root, worldDir)}: ${error.code ?? error.message}`);
  }
  const isResidue = (name) =>
    name === "v1.backup" ||
    name.startsWith(".v1.stage-") ||
    name.startsWith("v1.old-") ||
    name.startsWith(".v1.old-");
  const residue = entries.filter(isResidue);
  if (residue.length > 0) {
    const paths = residue.map((name) => relative(root, join(worldDir, name))).join("\n  ");
    fail(
      `legacy World backup/staging found under public/:\n  ${paths}\n` +
        `  move these OUTSIDE public/ (so the build can never include them) and re-run.`,
    );
  }
}

/**
 * Validate the pack and install it into public/world/v1.
 * `repoRoot`/`fs` exist only for tests; the destination is never caller-selectable.
 */
export async function copyWorldPack({ repoRoot = checkoutRootFromScript(), fs = fsImpl, hooks = {} } = {}) {
  const root = resolve(repoRoot);
  const source = join(root, SOURCE_REL);
  const target = join(root, TARGET_REL);
  const workDir = join(root, WORK_DIR_REL);

  await assertTargetPath(root, target, fs);
  await assertNoLegacyPublicResidue(fs, root);

  const release = await acquireLock(fs, root);
  try {
    await recoverInterrupted(root, fs, hooks);
    const claim = await classifyTarget(root, target, fs);
    await fs.mkdir(workDir, { recursive: true });
    await assertSameFilesystem(fs, root, workDir, target);

    const manifestPath = join(source, "manifest.json");
    const manifest = await readJsonFile(fs, manifestPath, "manifest.json");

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
      fs,
      await assertInside(fs, source, join(source, sceneRelative), "scene.json"),
      "scene.json",
    );
    const content = await readJsonFile(
      fs,
      await assertInside(fs, source, join(source, manifestRelative), "content"),
      "content",
    );
    if (scene?.schemaVersion !== 1) fail("scene schemaVersion must be 1");
    if (content?.schemaVersion !== 1) fail("content schemaVersion must be 1");

    const copies = [
      { relative: "manifest.json", absolute: await assertInside(fs, source, manifestPath, "manifest.json") },
      { relative: sceneRelative, absolute: await assertInside(fs, source, join(source, sceneRelative), "scene.json") },
      { relative: manifestRelative, absolute: await assertInside(fs, source, join(source, manifestRelative), "content") },
    ];
    for (const id of assetIds) {
      const asset = manifest.assets[id];
      if (!asset || typeof asset !== "object") fail(`manifest.assets.${id} must be an object`);
      const relativePath = assertSafeRelativePath(asset.path, `manifest.assets.${id}.path`);
      if (typeof asset.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(asset.sha256)) {
        fail(`manifest.assets.${id}.sha256 must be a SHA-256 hex digest`);
      }
      const absolute = await assertInside(fs, source, join(source, relativePath), `manifest.assets.${id}`);
      const digest = await sha256File(fs, absolute);
      if (digest.toLowerCase() !== asset.sha256.toLowerCase()) {
        fail(`checksum mismatch for ${relativePath}: expected ${asset.sha256}, got ${digest}`);
      }
      copies.push({ relative: relativePath, absolute });
    }

    const stamp = `${process.pid}-${Date.now()}`;
    const stagingAbs = join(workDir, `stage-${stamp}`);
    const backupAbs = join(workDir, `backup-${stamp}`);
    const written = [];

    // 2. stage everything, recording the digests we will verify on adoption.
    await fs.mkdir(stagingAbs, { recursive: true });
    const stagedFiles = [];
    for (const entry of copies) {
      const destination = join(stagingAbs, entry.relative);
      await fs.mkdir(dirname(destination), { recursive: true });
      await fs.copyFile(entry.absolute, destination);
      stagedFiles.push({ path: entry.relative, sha256: await sha256File(fs, destination) });
      written.push(entry.relative);
    }
    const stagedIdentity = identityOf(await lstatOrNull(fs, stagingAbs));
    maybeDie("staged");

    // 3. earlier classification cannot authorise what appeared meanwhile.
    assertClaimStillHolds(claim, await classifyTarget(root, target, fs));

    // 4. record the staged instance and previous state BEFORE any rename.
    const previous = { state: claim.state, identity: claim.identity };
    await writeTransaction(fs, root, {
      version: TRANSACTION_VERSION,
      id: stamp,
      target: TARGET_REL,
      source: SOURCE_REL,
      staging: `${WORK_DIR_REL}/stage-${stamp}`,
      backup: `${WORK_DIR_REL}/backup-${stamp}`,
      phase: "prepared",
      previous,
      stagedIdentity,
      stagedFiles,
    });

    let backedUp = false;
    try {
      // 5. swap: only an owned target is renamed to backup.
      if (claim.state === "owned") {
        maybeFail("rename-backup", "injected backup rename failure");
        // Test-only seam: lets a test race a foreign writer in at exactly this
        // point without depending on fs-call ordering. No-op in production.
        if (typeof hooks.beforeBackupRename === "function") await hooks.beforeBackupRename();
        await fs.rename(target, backupAbs);
        maybeDie("backed-up");
        // Confirm we moved the instance we claimed, not something swapped in
        // between the recheck and the rename. If not, stop before staging moves.
        await requireOwnedBackup(fs, root, backupAbs, previous, "after moving target to backup");
        backedUp = true;
      } else if (claim.state === "empty") {
        await fs.rmdir(target); // non-recursive: fails if it became non-empty
      }
      maybeFail("rename-stage", "injected staging rename failure");
      await fs.rename(stagingAbs, target);
      maybeDie("renamed");

      // 6. commit: ownership first, then (verified) backup, then the transaction.
      if (typeof hooks.beforeOwnershipWrite === "function") await hooks.beforeOwnershipWrite();
      // Only record ownership for the directory this run installed. Read the
      // live target and require it to be the staged instance; never adopt
      // whatever happens to sit at the path at commit time.
      await requireInstalledTarget(fs, root, target, stagedIdentity, "before writing ownership");
      await writeOwnership(fs, root, stagedIdentity);
      if (backedUp) {
        // Re-check right before the recursive delete: the path may have been
        // swapped again since it was created.
        await requireOwnedBackup(fs, root, backupAbs, previous, "before deleting backup");
        await fs.rm(backupAbs, { recursive: true, force: true });
      }
      await clearTransaction(fs, root);
    } catch (error) {
      await rollback({ claim, previous, root, target, stagingAbs, backupAbs, fs });
      throw error;
    }

    return { manifest, target, written };
  } finally {
    await release();
  }
}

/**
 * Best-effort restore after a failure inside the swap/commit block. Leaves the
 * transaction and any backup in place when the previous pack cannot be proven
 * restored, so the next run's recovery can finish the job. Only restores a
 * backup whose identity matches the recorded previous instance — anything else
 * is left untouched for a human to inspect.
 */
async function rollback({ claim, previous, root, target, stagingAbs, backupAbs, fs }) {
  const targetInfo = await lstatOrNull(fs, target);
  const backupInfo = await lstatOrNull(fs, backupAbs);

  if (claim.state === "owned" && !targetInfo && backupInfo) {
    let owned = false;
    try {
      owned = (await requireOwnedBackup(fs, root, backupAbs, previous, "rollback")) !== null;
    } catch {
      // A foreign directory is sitting at the backup path: do not restore or
      // delete it, and do not clear the transaction. Just stop here.
      return;
    }
    if (owned) {
      try {
        maybeFail("rollback", "injected rollback failure");
        await fs.rename(backupAbs, target);
      } catch {
        /* leave backup + transaction for the next run's recovery */
        return;
      }
    }
  }
  await fs.rm(stagingAbs, { recursive: true, force: true }).catch(() => {});
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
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
