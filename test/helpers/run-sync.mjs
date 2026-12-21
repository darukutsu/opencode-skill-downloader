// Child process: run ONE syncSkills() call against the mock GitHub server.
//
// Why a child? sync.ts captures SKILL_ROOT/LOG_PATH from process.env.HOME at
// import time, so each scenario needs a fresh process with HOME set first.
// Storage is file-backed (JSON under $HOME) so state survives between runs,
// like the real host's ctx.storage.
//
// Env: SYNC_CFG = JSON { port, owner, repo, branch, options, force }
// Stdout: one line "RESULT <json>" with the SyncResult (upserts trimmed).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { installFetchShim } from "./mock-github.mjs";

const cfg = JSON.parse(process.env.SYNC_CFG);
installFetchShim(cfg.port); // before importing dist/*

const { SkillStorage } = await import("../../dist/storage.js");
const { syncSkills } = await import("../../dist/sync.js");

// File-backed storage mock: JSON round-trip, exactly like a real store.
const storePath = join(process.env.HOME, ".test-storage.json");
const readStore = () => (existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf-8")) : {});
const writeStore = (store) => writeFileSync(storePath, JSON.stringify(store));
const ctx = {
  storage: {
    get: async (key) => readStore()[key] ?? null,
    set: async (key, value) => { const s = readStore(); s[key] = value; writeStore(s); },
    remove: async (key) => { const s = readStore(); delete s[key]; writeStore(s); },
  },
};

const storage = new SkillStorage(ctx, `${cfg.owner}/${cfg.repo}`);
const result = await syncSkills(
  { owner: cfg.owner, repo: cfg.repo, branch: cfg.branch ?? "main" },
  storage,
  cfg.options ?? {},
  cfg.force ?? false,
);

console.log("RESULT " + JSON.stringify({
  ...result,
  upserts: result.upserts.map(({ name, sha, content, path }) => ({ name, sha, content, path })),
}));
