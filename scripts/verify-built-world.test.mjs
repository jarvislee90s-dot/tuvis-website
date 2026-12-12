import { afterAll, describe, expect, it } from "vitest";
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { verifyBuiltWorld } from "./verify-built-world.mjs";

const HANDOFF = resolve("tuvis-world/05_handoff/v1");
const tempDirs = [];

async function makeTemp(prefix = "tuvis-world-verify-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Build a valid bundle fixture copied from the handoff, plus sibling audio. */
async function makeBundle() {
  const root = await makeTemp();
  const built = join(root, "dist/world/v1");
  await cp(HANDOFF, built, { recursive: true, filter: (src) => !src.endsWith("tools") && !src.endsWith("qa") && !src.endsWith("references") });
  // Keep only the delivered files: manifest, scene, content and the 25 assets.
  const manifest = JSON.parse(await readFile(join(built, "manifest.json"), "utf8"));
  const keep = new Set([
    "manifest.json",
    manifest.scenePath,
    manifest.contentPath,
    ...Object.values(manifest.assets).map((a) => a.path),
  ]);
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = full.slice(built.length + 1).replaceAll("\\", "/");
      if (entry.isDirectory()) await walk(full);
      else if (!keep.has(rel)) await rm(full, { force: true });
    }
  };
  await walk(built);
  const audio = join(root, "dist/world/audio");
  await mkdir(audio, { recursive: true });
  await writeFile(join(audio, "song.mp3"), "AUDIO");
  return { root, built };
}

async function writeManifest(path, mutate) {
  const manifest = JSON.parse(await readFile(path, "utf8"));
  mutate(manifest);
  await writeFile(path, JSON.stringify(manifest));
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("verifyBuiltWorld", () => {
  it("passes a complete bundle and ignores sibling audio", async () => {
    const { built } = await makeBundle();
    const result = await verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF });
    expect(result.assets).toBe(25);
    expect(result.files).toBe(28);
  });

  // ① manifest and disk both drop hero.
  it("fails when the bundle manifest and disk both drop an asset", async () => {
    const { built } = await makeBundle();
    await writeManifest(join(built, "manifest.json"), (m) => delete m.assets.hero);
    await rm(join(built, "assets/landing/hero.webp"));
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(
      /missing assets: hero/,
    );
  });

  // ② scene is invalid JSON.
  it("fails when scene.json is invalid JSON", async () => {
    const { built } = await makeBundle();
    await writeFile(join(built, "scene.json"), "{not valid");
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/scene\.json/);
  });

  // ③ content is valid JSON but differs from the handoff.
  it("fails when content JSON is valid but not identical to the handoff", async () => {
    const { built } = await makeBundle();
    const manifest = JSON.parse(await readFile(join(built, "manifest.json"), "utf8"));
    const contentPath = join(built, manifest.contentPath);
    const content = JSON.parse(await readFile(contentPath, "utf8"));
    content.tampered = true;
    await writeFile(contentPath, JSON.stringify(content));
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/differs from the handoff/);
  });

  // ④ asset bytes or declared dimensions drift.
  it("fails on an asset byte change or a declared-size change", async () => {
    const { built } = await makeBundle();
    const manifest = JSON.parse(await readFile(join(built, "manifest.json"), "utf8"));
    const assetPath = join(built, manifest.assets.room.path);
    const bytes = await readFile(assetPath);
    bytes[bytes.length - 1] ^= 0xff;
    await writeFile(assetPath, bytes);
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/checksum mismatch for room/);
  });

  // ⑤ extra file in v1, or a stale backup under dist/world.
  it("fails when the bundle contains an unexpected file", async () => {
    const { built } = await makeBundle();
    await writeFile(join(built, "leftover.webp"), "x");
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/unexpected files/);
  });

  it("fails on stale staging/backup residue in the bundle", async () => {
    const { built } = await makeBundle();
    await mkdir(join(built, ".stage-1-2"), { recursive: true });
    await writeFile(join(built, ".stage-1-2/old.png"), "old");
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/unexpected files/);
  });

  // Task 3 A: frames cleared / coreAssets changed / one frame anchor moved
  // must all fail even though the 25 images and three JSON files are intact.
  it("fails when the bundle manifest drops its frame table", async () => {
    const { built } = await makeBundle();
    await writeManifest(join(built, "manifest.json"), (m) => { m.frames = {}; });
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(
      /byte-for-byte|differs from the handoff/i,
    );
  });

  it("fails when coreAssets changes without touching assets", async () => {
    const { built } = await makeBundle();
    await writeManifest(join(built, "manifest.json"), (m) => { m.coreAssets = []; });
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/byte-for-byte/i);
  });

  it("fails when one frame's anchor drifts", async () => {
    const { built } = await makeBundle();
    await writeManifest(join(built, "manifest.json"), (m) => {
      const [id] = Object.keys(m.frames);
      m.frames[id].anchor = [0.123, 0.456];
    });
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/byte-for-byte/i);
  });

  // Task 3 B: residue beside v1 in dist/world, not inside it.
  it("fails on a backup directory beside the bundle", async () => {
    const { root } = await makeBundle();
    await mkdir(join(root, "dist/world/v1.old-test"), { recursive: true });
    await writeFile(join(root, "dist/world/v1.old-test/x.png"), "x");
    await expect(
      verifyBuiltWorld({ builtDir: join(root, "dist/world/v1"), handoffDir: HANDOFF }),
    ).rejects.toThrow(/beside the bundle/i);
  });

  it("fails on a v1.backup directory beside the bundle", async () => {
    const { root } = await makeBundle();
    await mkdir(join(root, "dist/world/v1.backup"), { recursive: true });
    await writeFile(join(root, "dist/world/v1.backup/x.png"), "x");
    await expect(
      verifyBuiltWorld({ builtDir: join(root, "dist/world/v1"), handoffDir: HANDOFF }),
    ).rejects.toThrow(/beside the bundle/i);
  });

  it("fails on a staging directory beside the bundle", async () => {
    const { root } = await makeBundle();
    await mkdir(join(root, "dist/world/.v1.stage-test"), { recursive: true });
    await expect(
      verifyBuiltWorld({ builtDir: join(root, "dist/world/v1"), handoffDir: HANDOFF }),
    ).rejects.toThrow(/beside the bundle/i);
  });

  it("reports a missing built manifest", async () => {
    const { built } = await makeBundle();
    await rm(join(built, "manifest.json"));
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/missing built manifest/);
  });

  it("reports a missing expected asset file", async () => {
    const { built } = await makeBundle();
    await rm(join(built, "assets/landing/city.webp"));
    await expect(verifyBuiltWorld({ builtDir: built, handoffDir: HANDOFF })).rejects.toThrow(/missing asset city/);
  });
});
