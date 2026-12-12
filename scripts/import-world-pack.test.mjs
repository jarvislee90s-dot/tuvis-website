import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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

async function makeTemp() {
  const dir = await mkdtemp(join(tmpdir(), "tuvis-world-import-"));
  tempDirs.push(dir);
  return dir;
}

function runImport(source, target) {
  return spawnSync(process.execPath, [SCRIPT, source, target], { encoding: "utf8" });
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
    const target = await makeTemp();
    const result = runImport(PACK, target);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("import-world-pack: copied 28 files");

    const manifest = JSON.parse(await readFile(join(target, "manifest.json"), "utf8"));
    for (const asset of Object.values(manifest.assets)) {
      const copied = await readFile(join(target, asset.path));
      expect(sha256(copied)).toBe(asset.sha256);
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

  it("rejects a tampered asset and writes nothing", async () => {
    const source = await makeTemp();
    await writeFixturePack(source, {
      assetBytes: Buffer.from("tampered-pixels"),
      sha: sha256(Buffer.from("original-pixels")),
    });
    const target = await makeTemp();
    const result = runImport(source, target);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/checksum/i);
    await expect(stat(join(target, "manifest.json"))).rejects.toThrow();
  });

  it("rejects paths escaping the pack and never copies outside it", async () => {
    const source = await makeTemp();
    const outside = join(source, "..", "outside.png");
    await writeFile(outside, "outside");
    await writeFixturePack(source, { assetPath: "../outside.png" });
    const target = await makeTemp();
    const result = runImport(source, target);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/inside the pack|relative/i);
    await expect(stat(join(target, "manifest.json"))).rejects.toThrow();
    await expect(stat(join(target, "outside.png"))).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("approved-pixels");
    await rm(outside, { force: true });
  });

  it("regenerating replaces the whole directory and leaves no stale files", async () => {
    const target = await makeTemp();
    expect(runImport(PACK, target).status).toBe(0);

    // Simulate a leftover from an older pack (e.g. a pre-WebP PNG) and a stray file.
    const stalePng = join(target, "assets/scene/workshop-base.png");
    await writeFile(stalePng, "old-png-bytes");
    await writeFile(join(target, "leftover.txt"), "stale");

    expect(runImport(PACK, target).status).toBe(0);

    await expect(stat(stalePng)).rejects.toThrow();
    await expect(stat(join(target, "leftover.txt"))).rejects.toThrow();
    const manifest = JSON.parse(await readFile(join(target, "manifest.json"), "utf8"));
    await expect(stat(join(target, manifest.assets.room.path))).resolves.toBeTruthy();
    // No staging/backup directories left next to the target.
    const siblings = await readdir(dirname(target));
    expect(siblings.filter((name) => name.includes(".stage-") || name.includes(".old-"))).toEqual([]);
  });

  it("does not touch the existing target when the source fails validation", async () => {
    const target = await makeTemp();
    expect(runImport(PACK, target).status).toBe(0);
    const before = await readFile(join(target, "manifest.json"), "utf8");

    const source = await makeTemp();
    await writeFixturePack(source, {
      assetBytes: Buffer.from("tampered-pixels"),
      sha: sha256(Buffer.from("original-pixels")),
    });
    expect(runImport(source, target).status).not.toBe(0);

    expect(await readFile(join(target, "manifest.json"), "utf8")).toBe(before);
  });
});
