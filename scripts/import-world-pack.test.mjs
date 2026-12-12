import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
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
function runImport(args = [], { cwd } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd });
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
    expect(result.stderr).toMatch(/does not own/i);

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
});
