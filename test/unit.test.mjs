import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTar, discoverInTarball } from "../dist/tarball.js";
import { parseGitHubUrl, extractDescription } from "../dist/github.js";
import { SkillStorage } from "../dist/storage.js";
import { buildTar } from "./helpers/tar.mjs";

const execFileAsync = promisify(execFile);

test("parseTar strips the top-level dir and filters non-skill files", () => {
  const files = parseTar(buildTar({
    "skills/a/SKILL.md": "# A",
    "skills/a/image.png": "x".repeat(5000),
    "src/index.ts": "code",
    "SKILLS.MD": "# Index",
  }, "repo-main/"));
  assert.deepEqual([...files.keys()].sort(), ["SKILLS.MD", "skills/a/SKILL.md"]);
  assert.equal(files.get("skills/a/SKILL.md").toString(), "# A");
});

test("parseTar handles GNU long-name entries", () => {
  const longPath = `skills/${"a".repeat(90)}/SKILL.md`;
  const files = parseTar(buildTar({ [longPath]: "# Long" }, "repo-main/"));
  assert.equal(files.get(longPath)?.toString(), "# Long");
});

test("parseTar stops at a truncated archive instead of throwing", () => {
  const good = buildTar({ "skills/a/SKILL.md": "# A" }, "repo-main/");
  const truncated = good.subarray(0, 512 + 100); // header + partial data
  assert.doesNotThrow(() => parseTar(truncated));
});

test("discoverInTarball: standard layout, .agents, depth limit", () => {
  const files = parseTar(buildTar({
    "skills/one/SKILL.md": "# One",
    ".agents/two/SKILL.md": "# Two",
    "skills/deep/a/b/c/d/SKILL.md": "# depth 5 below skills/, ok",
    "skills/deep/a/b/c/d/e/SKILL.md": "# depth 6 below skills/, dropped",
  }, "repo-main/"));
  const found = discoverInTarball(files).map((s) => s.path).sort();
  assert.deepEqual(found, [
    ".agents/two/SKILL.md",
    "skills/deep/a/b/c/d/SKILL.md",
    "skills/one/SKILL.md",
  ]);
});

test("discoverInTarball: root-level <dir>/SKILL.md coexists with standard layout", () => {
  const files = parseTar(buildTar({
    "skills/standard/SKILL.md": "# Standard",
    "browse/SKILL.md": "# Browse",
    "benchmark/SKILL.md": "# Benchmark",
    "SKILL.md": "# bare root file, dropped",
    "browser-skills/hackernews-frontpage/SKILL.md": "# deeper, no container, dropped",
  }, "repo-main/"));
  const found = discoverInTarball(files).map((s) => s.path).sort();
  assert.deepEqual(found, [
    "benchmark/SKILL.md",
    "browse/SKILL.md",
    "skills/standard/SKILL.md",
  ]);
});

test("discoverInTarball: marketplace layout only when no standard skills", () => {
  const marketplace = parseTar(buildTar({
    "teaching/skills/create-learning-path/SKILL.md": "# Teach",
    "docs/SKILL.md": "# root-level, no container segment",
  }, "repo-main/"));
  assert.deepEqual(discoverInTarball(marketplace).map((s) => s.path).sort(), [
    "docs/SKILL.md",
    "teaching/skills/create-learning-path/SKILL.md",
  ]);

  const mixed = parseTar(buildTar({
    "skills/standard/SKILL.md": "# Standard",
    "plugin/skills/nested/SKILL.md": "# Nested",
  }, "repo-main/"));
  assert.deepEqual(discoverInTarball(mixed).map((s) => s.path), ["skills/standard/SKILL.md"]);
});

test("discoverInTarball: root skills.md is case-insensitive", () => {
  const files = parseTar(buildTar({ "Skills.Md": "# Index" }, "repo-main/"));
  const found = discoverInTarball(files);
  assert.equal(found.length, 1);
  assert.equal(found[0].path, "skills.md");
});

test("parseGitHubUrl handles the configured URL forms", () => {
  assert.deepEqual(parseGitHubUrl("https://github.com/mattpocock/skills"), { owner: "mattpocock", repo: "skills", branch: "main" });
  assert.deepEqual(parseGitHubUrl("https://github.com/cursor/plugins/tree/dev"), { owner: "cursor", repo: "plugins", branch: "dev" });
  assert.deepEqual(parseGitHubUrl("git@github.com:anthropics/skills.git"), { owner: "anthropics", repo: "skills", branch: "main" });
  assert.deepEqual(parseGitHubUrl("garrytan/gstack"), { owner: "garrytan", repo: "gstack", branch: "main" });
  assert.equal(parseGitHubUrl("https://example.com/foo/bar"), null);
  assert.equal(parseGitHubUrl("not a url"), null);
});

test("extractDescription prefers the first heading", () => {
  assert.equal(extractDescription("# My Skill\nbody", "fallback"), "My Skill");
  assert.equal(extractDescription("A paragraph first.\n\n# Later", "fallback"), "Later"); // heading anywhere wins
  assert.equal(extractDescription("A paragraph first.\n\nplain text", "fallback"), "A paragraph first.");
  assert.equal(extractDescription("", "fallback"), "fallback");
});

test("storage round-trip strips content and drops legacy content on load", async () => {
  const store = new Map();
  const ctx = {
    storage: {
      get: async (k) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : null),
      set: async (k, v) => store.set(k, v),
      remove: async (k) => store.delete(k),
    },
  };
  const storage = new SkillStorage(ctx, "owner/repo");
  assert.equal(await storage.getState(), null);

  await storage.setState({
    repoUrl: "https://github.com/owner/repo",
    lastFetchedAt: "2026-01-01T00:00:00.000Z",
    skills: new Map([["a", { name: "a", description: "d", content: "SECRET", sha: "s1", path: "/tmp/a" }]]),
  });
  assert.ok(!JSON.stringify(store.get("skill-downloader/owner/repo")).includes("SECRET"), "content must not be persisted");

  const loaded = await storage.getState();
  assert.equal(loaded.skills.get("a").content, undefined);
  assert.equal(loaded.skills.get("a").sha, "s1");

  // Legacy state written by the old version, content still present:
  store.set("skill-downloader/owner/repo", {
    repoUrl: "", lastFetchedAt: "x",
    skills: [["a", { name: "a", description: "d", content: "OLD", sha: "s1", path: "/tmp/a" }]],
  });
  assert.equal((await storage.getState()).skills.get("a").content, undefined);

  await storage.removeState();
  assert.equal(await storage.getState(), null);
});

test("debug logging is off by default and on with the env flag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-downloader-debug-"));
  const run = (env) => execFileAsync(process.execPath, ["-e",
    "import(process.cwd() + '/dist/debug.js').then(async m => { m.debugLog('probe'); await m.flushDebugLog(); })",
  ], { cwd: new URL("..", import.meta.url).pathname, env: { ...process.env, ...env } });

  // DEBUG_PATH is absolute (/tmp/...), so point the child at a fresh file by
  // deleting any stale one first and checking presence after each run.
  const { unlinkSync } = await import("node:fs");
  if (existsSync("/tmp/opencode-skill-downloader-debug.log")) unlinkSync("/tmp/opencode-skill-downloader-debug.log");
  await run({});
  assert.equal(existsSync("/tmp/opencode-skill-downloader-debug.log"), false, "debug file must not be created by default");

  await run({ OPENCODE_SKILL_DOWNLOADER_DEBUG: "1" });
  assert.ok(readFileSync("/tmp/opencode-skill-downloader-debug.log", "utf-8").includes("probe"));
  unlinkSync("/tmp/opencode-skill-downloader-debug.log");
  rmSync(dir, { recursive: true, force: true });
});
