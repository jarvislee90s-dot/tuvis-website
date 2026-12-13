import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

// Exercise the real command-line entry point. Importing the module directly
// would route it through Vite's SSR transform, which relocates the shebang
// when the checkout uses CRLF line endings (Windows + core.autocrlf) and fails
// to parse the module at all. Spawning the script keeps the test black-box and
// platform-independent while still covering every validation and copy path.
const SCRIPT = resolve("scripts/import-world-pack.mjs");
const PACK = resolve("tuvis-world/05_handoff/v1");
const tempDirs = [];

async function makeTemp(prefix = "tuvis-world-import-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Run the CLI with optional raw args. */
function runImport(args = [], { cwd, env } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    cwd,
    env: { ...process.env, ...env },
  });
}

/** A throwaway checkout with the source pack copied in, so the CLI can run. */
async function makeCheckout({ withPack = true } = {}) {
  const root = await makeTemp("tuvis-world-checkout-");
  if (withPack) {
    await mkdir(join(root, "tuvis-world/05_handoff"), { recursive: true });
    await cpRecursive(PACK, join(root, "tuvis-world/05_handoff/v1"));
  }
  return root;
}

async function cpRecursive(from, to) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) await cpRecursive(source, target);
    else await writeFile(target, await readFile(source));
  }
}

/** Read a directory, retrying briefly: a SIGKILL'd child on CI can leave the
 *  rename visible a moment after waitpid returns. */
async function readdirSoon(dir, predicate, attempts = 20) {
  for (let i = 0; i < attempts; i += 1) {
    const entries = await readdir(dir).catch(() => []);
    const match = entries.find(predicate);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 25));
  }
  return undefined;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function writeFixturePack(dir, { assetBytes, assetPath = "assets/scene/workshop-base.webp", sha } = {}) {
  const bytes = assetBytes ?? Buffer.from("approved-pixels");
  const manifest = {
    schemaVersion: 1,
    packVersion: "test",
    assets: {
      room: {
        path: assetPath,
        width: 1,
        height: 1,
        alpha: false,
        sha256: sha ?? sha256(bytes),
      },
    },
    frames: {},
    coreAssets: ["room"],
    contentPath: "content/world.zh.json",
    scenePath: "scene.json",
  };
  await mkdir(dir, { recursive: true });
  await mkdir(join(dir, dirname(assetPath)), { recursive: true });
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "scene.json"), JSON.stringify({ schemaVersion: 1 }));
  await mkdir(join(dir, "content"), { recursive: true });
  await writeFile(join(dir, "content/world.zh.json"), JSON.stringify({ schemaVersion: 1 }));
  await writeFile(join(dir, assetPath), bytes);
  return manifest;
}

describe("import-world-pack command", () => {
  it("copies the approved pack with matching SHA-256 digests", async () => {
    const root = await makeCheckout();
    const result = runImport([`--repo-root=${root}`]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("import-world-pack: copied 28 files");

    const target = join(root, "public/world/v1");
    const manifest = JSON.parse(await readFile(join(target, "manifest.json"), "utf8"));
    for (const asset of Object.values(manifest.assets)) {
      expect(sha256(await readFile(join(target, asset.path)))).toBe(asset.sha256);
    }
    for (const relative of [manifest.contentPath, manifest.scenePath]) {
      const copied = await readFile(join(target, relative));
      expect(sha256(copied)).toBe(sha256(await readFile(join(PACK, relative))));
    }
    const content = JSON.parse(await readFile(join(target, manifest.contentPath), "utf8"));
    const scene = JSON.parse(await readFile(join(target, manifest.scenePath), "utf8"));
    expect(content.schemaVersion).toBe(1);
    expect(scene.schemaVersion).toBe(1);
    expect(content.equipment).toHaveLength(4);
    expect(scene.hotspots).toHaveLength(12);
  });

  // P1: a stray target argument could point at public/world and delete audio.
  it("rejects any positional target argument and writes nothing", async () => {
    const root = await makeCheckout();
    const audio = join(root, "public/world/audio");
    await mkdir(audio, { recursive: true });
    await writeFile(join(audio, "song.mp3"), "AUDIO");

    const result = runImport([PACK, join(root, "public/world")]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/takes no target\/path arguments/i);

    expect(await readFile(join(audio, "song.mp3"), "utf8")).toBe("AUDIO");
    await expect(stat(join(root, "public/world/v1"))).rejects.toThrow();
  });

  it("rejects a destination reached through a symlink", async () => {
    const root = await makeCheckout();
    const outside = await makeTemp("tuvis-world-outside-");
    await writeFile(join(outside, "keep.txt"), "SENTINEL");
    await mkdir(join(root, "public/world"), { recursive: true });
    await symlink(outside, join(root, "public/world/v1"));

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/symlink/i);

    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("SENTINEL");
  });

  // P1: an untracked, non-empty v1 from an older commit must not be deleted.
  it("refuses to replace a non-empty destination it does not own", async () => {
    const root = await makeCheckout();
    const v1 = join(root, "public/world/v1");
    await mkdir(join(v1, "assets"), { recursive: true });
    await writeFile(join(v1, "assets/old.png"), "OLD");

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/no ownership record|different directory/i);

    expect(await readFile(join(v1, "assets/old.png"), "utf8")).toBe("OLD");
  });

  it("regenerating replaces the whole owned directory and leaves no stale files", async () => {
    const root = await makeCheckout();
    const target = join(root, "public/world/v1");
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    // Ownership is recorded on the first write.
    expect(JSON.parse(await readFile(join(root, ".world-pack-work/ownership.json"), "utf8")).target).toBe(
      "public/world/v1",
    );

    const stalePng = join(target, "assets/scene/workshop-base.png");
    await writeFile(stalePng, "old-png-bytes");
    await writeFile(join(target, "leftover.txt"), "stale");
    await mkdir(join(root, "public/world/audio"), { recursive: true });
    await writeFile(join(root, "public/world/audio/song.mp3"), "AUDIO");

    expect(runImport([`--repo-root=${root}`]).status).toBe(0);

    await expect(stat(stalePng)).rejects.toThrow();
    await expect(stat(join(target, "leftover.txt"))).rejects.toThrow();
    const manifest = JSON.parse(await readFile(join(target, "manifest.json"), "utf8"));
    await expect(stat(join(target, manifest.assets.room.path))).resolves.toBeTruthy();
    // Sibling audio is untouched.
    expect(await readFile(join(root, "public/world/audio/song.mp3"), "utf8")).toBe("AUDIO");
    // No staging/backup directories left beside the target.
    const siblings = await readdir(join(root, "public/world"));
    expect(siblings.filter((name) => name.includes(".stage-") || name.includes(".old-"))).toEqual([]);
  });

  it("does not touch the existing target when the source fails validation", async () => {
    const root = await makeCheckout();
    const target = join(root, "public/world/v1");
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const before = await readFile(join(target, "manifest.json"), "utf8");

    const tampered = await makeCheckout({ withPack: false });
    await writeFixturePack(join(tampered, "tuvis-world/05_handoff/v1"), {
      assetBytes: Buffer.from("tampered-pixels"),
      sha: sha256(Buffer.from("original-pixels")),
    });

    const result = runImport([`--repo-root=${tampered}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/checksum/i);
    expect(await readFile(join(target, "manifest.json"), "utf8")).toBe(before);
  });

  it("resolves the checkout from the script, not the caller's cwd", async () => {
    const root = await makeCheckout();
    const elsewhere = await makeTemp("tuvis-world-cwd-");
    const result = runImport([`--repo-root=${root}`], { cwd: elsewhere });
    expect(result.status, result.stderr).toBe(0);
    await expect(stat(join(root, "public/world/v1/manifest.json"))).resolves.toBeTruthy();
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("rejects paths escaping the pack and never copies outside it", async () => {
    const root = await makeCheckout({ withPack: false });
    await mkdir(join(root, "tuvis-world/05_handoff"), { recursive: true });
    const outside = join(root, "tuvis-world/05_handoff/outside.webp");
    await writeFile(outside, "outside");
    await writeFixturePack(join(root, "tuvis-world/05_handoff/v1"), { assetPath: "../outside.webp" });

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/inside the pack|relative/i);
    await expect(stat(join(root, "public/world/v1/manifest.json"))).rejects.toThrow();
    await expect(stat(join(root, "public/world/v1/../outside.webp"))).rejects.toThrow();
    // The fixture wrote its own bytes there; the importer must not have copied over it.
    expect(await readFile(outside, "utf8")).toBe("approved-pixels");
  });

  // P2: staging/backups used to live in public/world, and an interrupted run
  // left residue that the next Vite build copied into dist.
  it("keeps staging and backups out of public/", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const worldEntries = await readdir(join(root, "public/world"));
    expect(worldEntries.filter((n) => n.startsWith(".v1.") || n.startsWith("v1.old-"))).toEqual([]);
    // Work artifacts live beside the checkout's public dir, not inside it.
    const work = await readdir(join(root, ".world-pack-work"));
    expect(work.filter((n) => n.startsWith("stage-") || n.startsWith("backup-"))).toEqual([]);
    expect(work).toContain("ownership.json");
  });

  // Task 2 A: old v1 already moved to backup, new v1 not yet in place.
  it("restores the previous pack when killed after moving it to backup", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "orig-marker.txt"), "ORIGINAL");

    const killed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "backed-up" } });
    expect(killed.status).toBe(137);
    await expect(stat(v1)).rejects.toThrow(); // old pack is now in backup
    const backups = (await readdir(join(root, ".world-pack-work"))).filter((n) => n.startsWith("backup-"));
    expect(backups).toHaveLength(1);

    // Confirm no importer is running, clear only the lock, re-run.
    await rm(join(root, ".world-pack-work/lock"));
    const rerun = runImport([`--repo-root=${root}`]);
    expect(rerun.status, rerun.stderr).toBe(0);
    const manifest = JSON.parse(await readFile(join(v1, "manifest.json"), "utf8"));
    expect(Object.keys(manifest.assets)).toHaveLength(25);
    // Backup consumed, only the fresh pack remains.
    const work = await readdir(join(root, ".world-pack-work"));
    expect(work.filter((n) => n.startsWith("backup-") || n.startsWith("stage-"))).toEqual([]);
  });

  // Task 2 B1: cold first run dies right after rename(stage, v1), before any
  // ownership write. Rerun must adopt the installed instance.
  it("adopts the installed directory when a cold run dies right after rename", async () => {
    const root = await makeCheckout();
    const killed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "renamed" } });
    expect(killed.status).toBe(137);
    await expect(stat(join(root, "public/world/v1/manifest.json"))).resolves.toBeTruthy();
    await expect(stat(join(root, ".world-pack-work/ownership.json"))).rejects.toThrow();

    await rm(join(root, ".world-pack-work/lock"));
    const rerun = runImport([`--repo-root=${root}`]);
    expect(rerun.status, rerun.stderr).toBe(0);
    const record = JSON.parse(await readFile(join(root, ".world-pack-work/ownership.json"), "utf8"));
    expect(Number.isFinite(record.identity?.ino)).toBe(true);
    // Further run still succeeds.
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
  });

  // Task 2 B2: overwrite dies right after rename; rerun recovers and completes.
  it("recovers an overwrite killed right after the new pack was renamed in", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "orig-marker.txt"), "ORIGINAL");

    const killed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "renamed" } });
    expect(killed.status).toBe(137);

    await rm(join(root, ".world-pack-work/lock"));
    const rerun = runImport([`--repo-root=${root}`]);
    expect(rerun.status, rerun.stderr).toBe(0);
    const manifest = JSON.parse(await readFile(join(v1, "manifest.json"), "utf8"));
    expect(Object.keys(manifest.assets)).toHaveLength(25);
    const work = await readdir(join(root, ".world-pack-work"));
    expect(work.filter((n) => n.startsWith("backup-") || n.startsWith("stage-"))).toEqual([]);
  });

  // Task 2 C1: ownership write fails — backup and transaction must survive the
  // failure so the next run can finish; the old pack is not silently lost.
  it("keeps the backup and transaction when the ownership write fails", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "orig-marker.txt"), "ORIGINAL");

    const failed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "fail:ownership" } });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toMatch(/injected ownership write failure/i);
    const work = await readdir(join(root, ".world-pack-work"));
    expect(work.filter((n) => n.startsWith("backup-"))).toHaveLength(1);
    await expect(stat(join(root, ".world-pack-work/transaction.json"))).resolves.toBeTruthy();

    // Without the fault, the next run recovers and completes.
    const ok = runImport([`--repo-root=${root}`]);
    expect(ok.status, ok.stderr).toBe(0);
    const after = await readdir(join(root, ".world-pack-work"));
    expect(after.filter((n) => n.startsWith("backup-") || n.startsWith("stage-"))).toEqual([]);
    await expect(stat(join(root, ".world-pack-work/transaction.json"))).rejects.toThrow();
  });

  // Task 2 C2: swap fails AND rollback fails — evidence is kept for recovery.
  it("keeps evidence when both the swap and the rollback fail", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "orig-marker.txt"), "ORIGINAL");

    const failed = runImport([`--repo-root=${root}`], {
      env: { TUVIS_IMPORT_BREAKPOINT: "fail:rename-stage,fail:rollback" },
    });
    expect(failed.status).not.toBe(0);
    await expect(stat(v1)).rejects.toThrow(); // old pack is in backup, new not in place
    const work = await readdir(join(root, ".world-pack-work"));
    expect(work.filter((n) => n.startsWith("backup-"))).toHaveLength(1);
    await expect(stat(join(root, ".world-pack-work/transaction.json"))).resolves.toBeTruthy();

    // Recovery restores the old pack, then the same run regenerates.
    const ok = runImport([`--repo-root=${root}`]);
    expect(ok.status, ok.stderr).toBe(0);
    const manifest = JSON.parse(await readFile(join(v1, "manifest.json"), "utf8"));
    expect(Object.keys(manifest.assets)).toHaveLength(25);
  });

  it("stops on a transaction whose staged instance is unknown", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await rm(v1, { recursive: true, force: true });
    await mkdir(v1, { recursive: true });
    await writeFile(join(v1, "foreign.txt"), "FOREIGN");
    await writeFile(
      join(root, ".world-pack-work/transaction.json"),
      JSON.stringify({
        version: 3,
        id: "bogus",
        target: "public/world/v1",
        source: "tuvis-world/05_handoff/v1",
        staging: ".world-pack-work/stage-bogus",
        backup: ".world-pack-work/backup-bogus",
        phase: "prepared",
        previous: { state: "owned", identity: { dev: 1, ino: 1 } },
        stagedIdentity: { dev: 2, ino: 2 },
        stagedFiles: [{ path: "manifest.json", sha256: "0".repeat(64) }],
      }),
    );

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/cannot attribute/i);
    expect(await readFile(join(v1, "foreign.txt"), "utf8")).toBe("FOREIGN");
    await expect(stat(join(root, ".world-pack-work/transaction.json"))).resolves.toBeTruthy();
  });

  it("refuses to run while another import holds the lock", async () => {
    const root = await makeCheckout();
    await mkdir(join(root, ".world-pack-work"), { recursive: true });
    await writeFile(join(root, ".world-pack-work/lock"), JSON.stringify({ pid: 999999 }));

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/already running/i);
    await expect(stat(join(root, "public/world/v1"))).rejects.toThrow();
  });

  it("blocks on legacy residue left in public/world, including v1.backup", async () => {
    const root = await makeCheckout();
    const legacy = join(root, "public/world/v1.backup");
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "sentinel.txt"), "SENTINEL");

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/legacy World backup\/staging/i);
    expect(await readFile(join(legacy, "sentinel.txt"), "utf8")).toBe("SENTINEL");
  });

  it("leaves the previous pack in place when the new source fails validation", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "sentinel.txt"), "SENTINEL");

    const manifestPath = join(root, "tuvis-world/05_handoff/v1/manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.assets.room.sha256 = "0".repeat(64);
    await writeFile(manifestPath, JSON.stringify(manifest));

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/checksum/i);
    expect(await readFile(join(v1, "sentinel.txt"), "utf8")).toBe("SENTINEL");
    const work = await readdir(join(root, ".world-pack-work"));
    expect(work.filter((n) => n.startsWith("stage-") || n.startsWith("backup-"))).toEqual([]);
  });

  // P1 (second review) A: a regular file at public/world/v1 must be refused,
  // not treated as an empty directory and replaced.
  it("refuses to replace a regular file at the target path", async () => {
    const root = await makeCheckout();
    await mkdir(join(root, "public/world"), { recursive: true });
    const v1 = join(root, "public/world/v1");
    await writeFile(v1, "I AM A FILE");

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/non-directory/i);
    expect(await readFile(v1, "utf8")).toBe("I AM A FILE");
  });

  // P1 B: ownership is bound to the directory instance, not the path. A
  // different directory placed at the same path after ours was moved away must
  // not be deleted on the strength of the old record.
  it("refuses a lookalike directory that replaced the owned one", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    const backup = join(root, "original-backup");
    await rename(v1, backup);
    await mkdir(v1, { recursive: true });
    await writeFile(join(v1, "my-important.txt"), "USER FILE");

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/different directory|does not own|replaced/i);
    expect(await readFile(join(v1, "my-important.txt"), "utf8")).toBe("USER FILE");
    await expect(stat(join(backup, "manifest.json"))).resolves.toBeTruthy();
  });

  // D: cold generate then two more overwrites, each replacing the owned instance.
  it("generates cold then overwrites twice, refreshing ownership each time", async () => {
    const root = await makeCheckout();
    const v1 = join(root, "public/world/v1");
    await mkdir(join(root, "public/world/audio"), { recursive: true });
    await writeFile(join(root, "public/world/audio/s.mp3"), "AUDIO");

    for (let run = 1; run <= 3; run += 1) {
      const result = runImport([`--repo-root=${root}`]);
      expect(result.status, `run ${run}: ${result.stderr}`).toBe(0);
      const record = JSON.parse(await readFile(join(root, ".world-pack-work/ownership.json"), "utf8"));
      expect(record.version).toBe(2);
      expect(Number.isFinite(record.identity?.dev)).toBe(true);
      expect(Number.isFinite(record.identity?.ino)).toBe(true);
    }

    // A stale file dropped into the owned directory is cleared on the next run.
    await writeFile(join(v1, "stale-old.png"), "old");
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    await expect(stat(join(v1, "stale-old.png"))).rejects.toThrow();
    expect(await readFile(join(root, "public/world/audio/s.mp3"), "utf8")).toBe("AUDIO");
  });

  // C: a readdir failure must be reported, not silently treated as "empty".
  // Task 1: a directory that appears while staging must not be replaced, for
  // both the absent and empty starting states. The hook creates v1 on the second
  // classify (the pre-swap recheck), exactly the window the reviewer used.
  for (const startState of ["absent", "empty"]) {
    it(`refuses a directory that appears during staging when starting ${startState}`, async () => {
      const root = await makeCheckout();
      const v1 = join(root, "public/world/v1");
      await mkdir(join(root, "public/world/audio"), { recursive: true });
      await writeFile(join(root, "public/world/audio/s.mp3"), "AUDIO");
      if (startState === "empty") await mkdir(v1, { recursive: true });

      const realFs = await import("node:fs/promises");
      const { copyWorldPack } = await import("./import-world-pack.mjs");
      let targetLstats = 0;
      const racingFs = {
        ...realFs,
        lstat: async (path, ...rest) => {
          if (resolve(path) === resolve(v1)) {
            targetLstats += 1;
            // Second inspect = the recheck; a foreign writer wins the race.
            if (targetLstats === 2) {
              await realFs.mkdir(v1, { recursive: true });
              await realFs.writeFile(join(v1, "user-sentinel.txt"), "MINE");
            }
          }
          return realFs.lstat(path, ...rest);
        },
      };

      await expect(copyWorldPack({ repoRoot: root, fs: racingFs })).rejects.toThrow(
        /appeared|changed while the pack was being staged|no ownership record/i,
      );
      expect(await readFile(join(v1, "user-sentinel.txt"), "utf8")).toBe("MINE");
      expect(await readFile(join(root, "public/world/audio/s.mp3"), "utf8")).toBe("AUDIO");
      // No backup of the foreign directory was created.
      const work = await readdir(join(root, ".world-pack-work")).catch(() => []);
      expect(work.filter((n) => n.startsWith("backup-"))).toEqual([]);
    });
  }

  // Review 4 A: a foreign directory swapped in at v1 right before the backup
  // rename must be detected. This is exercised deterministically at the
  // backup-rename seam via the test-only hook; the recheck that guards the
  // earlier window has its own cases in the "appears during staging" suite.
  it("refuses a foreign directory that replaced v1 just before the backup rename", async () => {
    const root = await makeCheckout();
    const v1 = join(root, "public/world/v1");
    await mkdir(join(root, "public/world/audio"), { recursive: true });
    await writeFile(join(root, "public/world/audio/s.mp3"), "AUDIO");
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    // Sanity: the run must recognise this as an owned target, or the hook is moot.
    expect(JSON.parse(await readFile(join(root, ".world-pack-work/ownership.json"), "utf8")).identity.ino).toBeGreaterThanOrEqual(0);

    const realFs = await import("node:fs/promises");
    const { copyWorldPack } = await import("./import-world-pack.mjs");
    let fired = false;
    const hooks = {
      beforeBackupRename: async () => {
        fired = true;
        await realFs.rm(v1, { recursive: true, force: true });
        await realFs.mkdir(v1, { recursive: true });
        await realFs.writeFile(join(v1, "user-sentinel.txt"), "MINE");
      },
    };

    let outcome;
    try {
      await copyWorldPack({ repoRoot: root, hooks });
      outcome = "resolved";
    } catch (error) {
      outcome = `rejected: ${error.message.split("\n")[0]}`;
    }
    expect(fired, `backup-rename hook must fire; outcome=${outcome}`).toBe(true);
    expect(outcome).toMatch(/rejected: .*not the directory this transaction recorded/i);
    // The foreign directory was moved to backup by the rename and preserved.
    const work = await readdir(join(root, ".world-pack-work"));
    const backups = work.filter((n) => n.startsWith("backup-"));
    expect(backups).toHaveLength(1);
    expect(
      await readFile(join(root, ".world-pack-work", backups[0], "user-sentinel.txt"), "utf8"),
    ).toBe("MINE");
    await expect(stat(join(root, ".world-pack-work/transaction.json"))).resolves.toBeTruthy();
    await expect(stat(join(v1, "manifest.json"))).rejects.toThrow();
    expect(await readFile(join(root, "public/world/audio/s.mp3"), "utf8")).toBe("AUDIO");
  });

  // Review 4 B1: killed after the old pack was moved to backup; a foreign dir
  // swapped in at the backup path must not be restored to v1 or deleted.
  it("refuses to restore a foreign directory placed at the backup path", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "orig-marker.txt"), "ORIGINAL");
    const killed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "backed-up" } });
    expect(killed.status).toBe(137);

    const work = join(root, ".world-pack-work");
    const backup = await readdirSoon(work, (n) => n.startsWith("backup-"));
    expect(backup, "backup dir should exist after the backed-up kill").toBeDefined();
    const backupAbs = join(work, backup);
    await rm(backupAbs, { recursive: true, force: true });
    await mkdir(backupAbs, { recursive: true });
    await writeFile(join(backupAbs, "foreign-sentinel.txt"), "FOREIGN");

    await rm(join(work, "lock"));
    const result = runImport([`--repo-root=${root}`]);
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toMatch(/not the directory this transaction recorded/i);
    // The foreign directory stays where it is, with its file.
    expect(await readFile(join(backupAbs, "foreign-sentinel.txt"), "utf8")).toBe("FOREIGN");
    // v1 is still absent; the transaction is kept.
    await expect(stat(v1)).rejects.toThrow();
    await expect(stat(join(work, "transaction.json"))).resolves.toBeTruthy();
  });

  // Review 4 B2: killed after the new pack was renamed in; a foreign dir at the
  // backup path must stop the commit before ownership is written or the backup
  // is deleted.
  it("refuses to commit when a foreign directory sits at the backup path", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "orig-marker.txt"), "ORIGINAL");
    const killed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "renamed" } });
    expect(killed.status).toBe(137);

    const work = join(root, ".world-pack-work");
    const backup = await readdirSoon(work, (n) => n.startsWith("backup-"));
    expect(backup, "backup dir should exist after the backed-up kill").toBeDefined();
    const backupAbs = join(work, backup);
    await rm(backupAbs, { recursive: true, force: true });
    await mkdir(backupAbs, { recursive: true });
    await writeFile(join(backupAbs, "foreign-sentinel.txt"), "FOREIGN");
    const ownershipBefore = await readFile(join(work, "ownership.json"), "utf8");

    await rm(join(work, "lock"));
    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/not the directory this transaction recorded/i);
    expect(await readFile(join(backupAbs, "foreign-sentinel.txt"), "utf8")).toBe("FOREIGN");
    // Ownership was not rewritten; the transaction is kept.
    expect(await readFile(join(work, "ownership.json"), "utf8")).toBe(ownershipBefore);
    await expect(stat(join(work, "transaction.json"))).resolves.toBeTruthy();
  });

  // Review 5 P2 #1: the commit path wrote v1's current identity into ownership
  // without checking it was the staged directory, so a directory that replaced
  // v1 after the rename was claimed as ours and deleted on the next run.
  it("refuses to record ownership for a directory that is not the staged one", async () => {
    const root = await makeCheckout();
    const v1 = join(root, "public/world/v1");
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);

    const realFs = await import("node:fs/promises");
    const { copyWorldPack } = await import("./import-world-pack.mjs");
    const hooks = {
      beforeOwnershipWrite: async () => {
        await realFs.rm(v1, { recursive: true, force: true });
        await realFs.mkdir(v1, { recursive: true });
        await realFs.writeFile(join(v1, "user-sentinel.txt"), "MINE");
      },
    };

    await expect(copyWorldPack({ repoRoot: root, hooks })).rejects.toThrow(
      /not the staged directory|is not the directory this transaction installed/i,
    );
    // The foreign directory is not deleted.
    expect(await readFile(join(v1, "user-sentinel.txt"), "utf8")).toBe("MINE");
    // The transaction is kept for inspection.
    await expect(stat(join(root, ".world-pack-work/transaction.json"))).resolves.toBeTruthy();
  });

  // Review 5 P2 #1 (follow-through): after the refusal above, a further import
  // must not treat the foreign directory as owned and delete it.
  it("does not delete a foreign directory on a follow-up import", async () => {
    const root = await makeCheckout();
    const v1 = join(root, "public/world/v1");
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);

    const realFs = await import("node:fs/promises");
    const { copyWorldPack } = await import("./import-world-pack.mjs");
    let injected = false;
    const hooks = {
      beforeOwnershipWrite: async () => {
        injected = true;
        await realFs.rm(v1, { recursive: true, force: true });
        await realFs.mkdir(v1, { recursive: true });
        await realFs.writeFile(join(v1, "user-sentinel.txt"), "MINE");
      },
    };
    await expect(copyWorldPack({ repoRoot: root, hooks })).rejects.toThrow();
    expect(injected).toBe(true);
    await rm(join(root, ".world-pack-work/lock")).catch(() => {});
    await rm(join(root, ".world-pack-work/transaction.json")).catch(() => {});

    const followUp = runImport([`--repo-root=${root}`]);
    expect(followUp.status).not.toBe(0);
    expect(await readFile(join(v1, "user-sentinel.txt"), "utf8")).toBe("MINE");
  });

  // Review 5 P2 #2: recovery verified the backup, wrote ownership, then deleted
  // the backup without re-checking. A backup swapped during the ownership write
  // was deleted.
  it("re-checks the backup right before deleting it during recovery", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "orig-marker.txt"), "ORIGINAL");
    const killed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "renamed" } });
    expect(killed.status).toBe(137);

    const work = join(root, ".world-pack-work");
    await rm(join(work, "lock"));
    const realFs = await import("node:fs/promises");
    const { copyWorldPack } = await import("./import-world-pack.mjs");
    const hooks = {
      beforeRecoveryOwnershipWrite: async () => {
        const backup = (await realFs.readdir(work)).find((n) => n.startsWith("backup-"));
        const babs = join(work, backup);
        await realFs.rm(babs, { recursive: true, force: true });
        await realFs.mkdir(babs, { recursive: true });
        await realFs.writeFile(join(babs, "foreign-sentinel.txt"), "FOREIGN");
      },
    };

    await expect(copyWorldPack({ repoRoot: root, hooks })).rejects.toThrow(
      /not the directory this transaction recorded/i,
    );
    // The foreign backup is still there with its file.
    const backup = (await readdir(work)).find((n) => n.startsWith("backup-"));
    expect(backup).toBeDefined();
    expect(await readFile(join(work, backup, "foreign-sentinel.txt"), "utf8")).toBe("FOREIGN");
    await expect(stat(join(work, "transaction.json"))).resolves.toBeTruthy();
  });

  it("reports a directory read failure instead of treating it as empty", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    await writeFile(join(v1, "sentinel.txt"), "SENTINEL");

    const realFs = await import("node:fs/promises");
    const { copyWorldPack } = await import("./import-world-pack.mjs");
    const failingFs = {
      ...realFs,
      readdir: async (dir, ...rest) => {
        if (resolve(dir) === resolve(v1)) {
          const error = new Error("permission denied");
          error.code = "EACCES";
          throw error;
        }
        return realFs.readdir(dir, ...rest);
      },
    };

    await expect(copyWorldPack({ repoRoot: root, fs: failingFs })).rejects.toThrow(/cannot read target directory/i);
    expect(await readFile(join(v1, "sentinel.txt"), "utf8")).toBe("SENTINEL");
  });
});
