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

  it("recovers an interrupted run that died between the two renames", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);

    const v1 = join(root, "public/world/v1");
    const work = join(root, ".world-pack-work");
    const backup = join(work, "backup-111-222");
    // Simulate: old v1 already moved aside, new v1 not swapped in, run killed.
    await rename(v1, backup);
    await writeFile(
      join(work, "transaction.json"),
      JSON.stringify({
        version: 2,
        target: "public/world/v1",
        source: "tuvis-world/05_handoff/v1",
        staging: ".world-pack-work/stage-111-222",
        backup: ".world-pack-work/backup-111-222",
        phase: "staging",
      }),
    );

    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    await expect(stat(join(v1, "manifest.json"))).resolves.toBeTruthy();
    await expect(stat(backup)).rejects.toThrow();
    await expect(stat(join(work, "transaction.json"))).rejects.toThrow();
  });

  // Task 2 A: a real child process dies between the two renames, leaving a real
  // lock behind. A plain retry is blocked; after removing the confirmed-stale
  // lock, the rerun restores and completes.
  it("recovers a real interrupted overwrite after the stale lock is cleared", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    const v1 = join(root, "public/world/v1");
    const before = await readFile(join(v1, "manifest.json"), "utf8");

    const killed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "staged" } });
    expect(killed.status).toBe(137);

    // Lock stays behind and blocks an immediate retry.
    const blocked = runImport([`--repo-root=${root}`]);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toMatch(/already running/i);
    expect(await readFile(join(v1, "manifest.json"), "utf8")).toBe(before);

    // Operator confirms no importer is running, clears only the lock, re-runs.
    await rm(join(root, ".world-pack-work/lock"));
    const rerun = runImport([`--repo-root=${root}`]);
    expect(rerun.status, rerun.stderr).toBe(0);
    const manifest = JSON.parse(await readFile(join(v1, "manifest.json"), "utf8"));
    expect(Object.keys(manifest.assets)).toHaveLength(25);
    const work = await readdir(join(root, ".world-pack-work"));
    expect(work.filter((n) => n.startsWith("stage-") || n.startsWith("backup-"))).toEqual([]);
    await expect(stat(join(root, ".world-pack-work/transaction.json"))).rejects.toThrow();
  });

  // Task 2 B: cold first generation dies after the swap but before ownership is
  // written. The rerun must adopt the installed instance, not refuse it.
  it("adopts the installed directory when a cold run dies before writing ownership", async () => {
    const root = await makeCheckout();
    const killed = runImport([`--repo-root=${root}`], { env: { TUVIS_IMPORT_BREAKPOINT: "swapped" } });
    expect(killed.status).toBe(137);
    // New v1 is in place, ownership is not yet written.
    await expect(stat(join(root, "public/world/v1/manifest.json"))).resolves.toBeTruthy();
    await expect(stat(join(root, ".world-pack-work/ownership.json"))).rejects.toThrow();

    await rm(join(root, ".world-pack-work/lock"));
    const rerun = runImport([`--repo-root=${root}`]);
    expect(rerun.status, rerun.stderr).toBe(0);
    const record = JSON.parse(await readFile(join(root, ".world-pack-work/ownership.json"), "utf8"));
    expect(Number.isFinite(record.identity?.ino)).toBe(true);

    // A further run still succeeds.
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
  });

  it("stops on a transaction whose target it cannot attribute", async () => {
    const root = await makeCheckout();
    expect(runImport([`--repo-root=${root}`]).status).toBe(0);
    // Replace the owned instance and inject a transaction claiming an unrelated
    // installed instance, so neither `installed` nor `previous` match.
    const v1 = join(root, "public/world/v1");
    await rm(v1, { recursive: true, force: true });
    await mkdir(v1, { recursive: true });
    await writeFile(join(v1, "foreign.txt"), "FOREIGN");
    await writeFile(
      join(root, ".world-pack-work/transaction.json"),
      JSON.stringify({
        version: 2,
        id: "bogus",
        target: "public/world/v1",
        source: "tuvis-world/05_handoff/v1",
        staging: ".world-pack-work/stage-bogus",
        backup: ".world-pack-work/backup-bogus",
        phase: "swapped",
        previous: { dev: 1, ino: 1 },
        installed: { dev: 2, ino: 2 },
      }),
    );

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/cannot attribute/i);
    expect(await readFile(join(v1, "foreign.txt"), "utf8")).toBe("FOREIGN");
    // Evidence is kept.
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

  it("blocks on legacy residue left in public/world by an older importer", async () => {
    const root = await makeCheckout();
    const legacy = join(root, "public/world/.v1.stage-999-1");
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "old.png"), "old");

    const result = runImport([`--repo-root=${root}`]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/legacy World staging\/backup/i);
    expect(await readFile(join(legacy, "old.png"), "utf8")).toBe("old");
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
