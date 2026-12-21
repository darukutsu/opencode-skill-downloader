import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const plugin = (await import("../dist/index.js")).default;

test("setup registers /skills-refresh and reloads commands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-downloader-cmd-"));
  const skillFile = join(dir, "SKILL.md");
  writeFileSync(skillFile, "# Demo\n");

  const added = [];
  let commandReloads = 0;
  let skillTransforms = 0;
  const ctx = {
    options: {
      skillUrls: ["https://github.com/owner/repo"],
      minSyncIntervalMs: 15 * 60 * 1000,
    },
    command: {
      transform: async (cb) => { cb({ add: (def) => added.push(def) }); return { dispose: async () => {} }; },
      reload: async () => { commandReloads++; },
    },
    skill: {
      transform: async (cb) => { skillTransforms++; cb({ get: () => undefined, add: () => {}, update: () => {}, remove: () => {} }); return { dispose: async () => {} }; },
      reload: async () => {},
    },
    session: { prompt: async () => {} },
    storage: {
      // Fresh state: the background sync re-registers from disk, no network.
      get: async (key) => key === "skill-downloader/owner/repo"
        ? { repoUrl: "", lastFetchedAt: new Date().toISOString(), skills: [["demo", { name: "demo", description: "d", sha: "abc", path: skillFile }]] }
        : null,
      set: async () => {},
      remove: async () => {},
    },
  };

  const cleanup = await plugin.setup(ctx);
  assert.equal(typeof cleanup, "function");

  assert.equal(added.length, 1, "exactly one command should be registered");
  assert.equal(added[0].name, "skills-refresh");
  assert.match(added[0].description, /Refresh/);
  assert.equal(typeof added[0].execute, "function");
  assert.equal(commandReloads, 1, "commands must be reloaded after registration");

  // Second setup (hot-reload dedup): command already registered, no duplicate.
  await plugin.setup(ctx);
  assert.equal(added.length, 1);

  await cleanup();
});
