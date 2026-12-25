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
  const synthetics = [];
  let prompts = 0;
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
    session: {
      prompt: async () => { prompts++; },
      synthetic: async (msg) => { synthetics.push(msg); },
    },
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

  // Second setup (host reload/re-scope disposes the previous registration
  // without necessarily calling cleanup first): the command must be
  // re-registered, not suppressed by a module-level flag.
  await plugin.setup(ctx);
  assert.equal(added.length, 2, "reload must re-register /skills-refresh");
  assert.equal(added[1].name, "skills-refresh");
  assert.equal(commandReloads, 2, "commands must be reloaded on each setup");

  // Executing the command must report via synthetic messages only —
  // session.prompt would trigger an AI turn.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("not found", { status: 404 });
  try {
    await added[0].execute({ sessionID: "ses_test", delivery: "queue" });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(prompts, 0, "execute must not prompt the session (no AI turn)");
  assert.equal(synthetics.length, 2);
  assert.match(synthetics[0].text, /Refreshing skills/);
  assert.equal(synthetics[0].resume, false);
  assert.equal(synthetics[1].text, "Skills refresh complete.");
  assert.equal(synthetics[1].resume, false);

  await cleanup();
});
