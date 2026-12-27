import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const plugin = (await import("../dist/index.js")).default;

test("setup registers a refresh RPC handler (no command/session APIs)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-downloader-rpc-"));
  const skillFile = join(dir, "SKILL.md");
  writeFileSync(skillFile, "# Demo\n");

  const registrations = [];
  let skillTransforms = 0;
  const ctx = {
    options: {
      skillUrls: ["https://github.com/owner/repo"],
      minSyncIntervalMs: 15 * 60 * 1000,
    },
    // No `command` or `session` in the mock: setup must not touch them.
    rpc: {
      register: async (definition, handlers) => {
        const registration = {
          definition,
          handlers,
          disposed: false,
          dispose: async () => { registration.disposed = true; },
        };
        registrations.push(registration);
        return registration;
      },
    },
    skill: {
      transform: async (cb) => { skillTransforms++; cb({ get: () => undefined, add: () => {}, update: () => {}, remove: () => {} }); return { dispose: async () => {} }; },
      reload: async () => {},
    },
    storage: {
      // Fresh state: sync re-registers from disk, no network.
      get: async (key) => key === "skill-downloader/owner/repo"
        ? { repoUrl: "", lastFetchedAt: new Date().toISOString(), skills: [["demo", { name: "demo", description: "d", sha: "abc", path: skillFile }]] }
        : null,
      set: async () => {},
      remove: async () => {},
    },
  };

  const cleanup = await plugin.setup(ctx);
  assert.equal(typeof cleanup, "function");
  assert.equal(registrations.length, 1, "exactly one RPC registration");
  assert.equal(registrations[0].definition.id, "skill-downloader");
  assert.equal(typeof registrations[0].handlers.refresh, "function");

  // Second setup (host reload/re-scope): re-register, disposing the first.
  await plugin.setup(ctx);
  assert.equal(registrations.length, 2, "reload must re-register the RPC handler");
  assert.equal(registrations[0].disposed, true, "previous registration must be disposed");

  // The handler forces a sync and reports success, without any session.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("not found", { status: 404 });
  try {
    const result = await registrations[1].handlers.refresh({});
    assert.equal(result.ok, true);
    assert.match(result.message, /Skills refresh complete/);
    assert.ok(skillTransforms > 0, "refresh must re-register skills");
  } finally {
    globalThis.fetch = realFetch;
  }

  await cleanup();
});
