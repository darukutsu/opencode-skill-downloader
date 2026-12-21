import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockGitHub } from "./helpers/mock-github.mjs";

const execFileAsync = promisify(execFile);
const V1 = "# Ask Matt\nOriginal instructions.";
const V2 = "# Ask Matt\nUPGRADED instructions v2.";

let mock;
let home;
let skillFile;

before(async () => {
  home = mkdtempSync(join(tmpdir(), "skill-downloader-test-"));
  // sync.ts appends to ~/.local/share/opencode/log/opencode.log on success.
  mkdirSync(join(home, ".local", "share", "opencode", "log"), { recursive: true });
  mock = createMockGitHub();
  mock.port = await mock.listen();
  skillFile = join(home, ".config", "opencode", "skills", "owner", "repo", "ask-matt", "SKILL.md");
});

after(async () => {
  await mock.close();
  rmSync(home, { recursive: true, force: true });
});

/** Run one syncSkills() in a fresh child process with this test's HOME. */
async function sync(opts) {
  const { stdout } = await execFileAsync(process.execPath, ["test/helpers/run-sync.mjs"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      HOME: home,
      SYNC_CFG: JSON.stringify({ port: mock.port, owner: "owner", repo: "repo", branch: "main", ...opts }),
    },
  });
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
  assert.ok(line, `no RESULT line in child output:\n${stdout}`);
  return JSON.parse(line.slice("RESULT ".length));
}

test("first sync downloads skills via tarball and writes them to disk", async () => {
  mock.setRepo("owner/repo", {
    files: {
      "skills/ask-matt/SKILL.md": V1,
      "skills/ask-matt/notes.txt": "not a skill",
      "README.md": "# repo",
    },
  });
  const before = mock.requestCount();
  const res = await sync({ force: true, options: { minSyncIntervalMs: 0 } });
  assert.equal(res.downloaded, 1);
  assert.equal(res.updated, 0);
  assert.equal(res.skipped, false);
  assert.equal(res.upserts.length, 1);
  assert.equal(res.upserts[0].name, "ask-matt");
  assert.equal(res.upserts[0].content, V1);
  assert.equal(readFileSync(skillFile, "utf-8"), V1);
  // Exactly one network round trip: the tarball.
  assert.equal(mock.requestCount() - before, 1);
});

test("upgrading an existing skill downloads the new version and updates state", async () => {
  // Upstream publishes v2; state still holds v1's sha.
  mock.setRepo("owner/repo", { files: { "skills/ask-matt/SKILL.md": V2 } });
  const res = await sync({ force: true, options: { minSyncIntervalMs: 0 } });
  assert.equal(res.downloaded, 0);
  assert.equal(res.updated, 1, JSON.stringify(res));
  assert.equal(res.upserts[0].content, V2);
  assert.equal(readFileSync(skillFile, "utf-8"), V2);
});

test("unchanged skill is skipped (sha match, no rewrite)", async () => {
  const res = await sync({ force: true, options: { minSyncIntervalMs: 0 } });
  assert.equal(res.downloaded, 0);
  assert.equal(res.updated, 0);
  assert.equal(res.upserts.length, 0);
});

test("fresh state skips the network and re-registers from disk", async () => {
  const before = mock.requestCount();
  const res = await sync({ force: false, options: { minSyncIntervalMs: 15 * 60 * 1000 } });
  assert.equal(res.skipped, true);
  assert.equal(mock.requestCount(), before, "no HTTP request should be made");
  assert.equal(res.upserts.length, 1);
  assert.equal(res.upserts[0].content, V2);
});

test("deleted disk file self-heals even when sha matches", async () => {
  rmSync(skillFile);
  const res = await sync({ force: true, options: { minSyncIntervalMs: 0 } });
  assert.equal(res.downloaded, 1);
  assert.equal(readFileSync(skillFile, "utf-8"), V2);
});

test("removed upstream skill is reported as a removal and dropped from state", async () => {
  mock.setRepo("owner/repo", { files: { "skills/other/SKILL.md": "# Other\n" } });
  const res = await sync({ force: true, options: { minSyncIntervalMs: 0 } });
  assert.deepEqual(res.removals, ["ask-matt"]);
  assert.equal(res.downloaded, 1);
  assert.equal(existsSync(join(home, ".config", "opencode", "skills", "owner", "repo", "other", "SKILL.md")), true);
});

test("tarball 404 falls back to the Contents API and raw files", async () => {
  mock.setRepo("owner/repo", {
    tarballStatus: 404,
    files: { "skills/from-api/SKILL.md": "# From API\nvia contents api" },
  });
  const res = await sync({ force: true, options: { minSyncIntervalMs: 0 } });
  assert.equal(res.downloaded, 1, JSON.stringify(res));
  assert.equal(res.upserts[0].name, "from-api");
  assert.equal(res.upserts[0].content, "# From API\nvia contents api");
});

test("API fallback also discovers root-level <dir>/SKILL.md", async () => {
  mock.setRepo("owner/repo", {
    tarballStatus: 404,
    files: { "browse/SKILL.md": "# Browse\nroot-level via api" },
  });
  const res = await sync({ force: true, options: { minSyncIntervalMs: 0 } });
  assert.equal(res.downloaded, 1, JSON.stringify(res));
  assert.equal(res.upserts[0].name, "browse");
  assert.equal(res.upserts[0].content, "# Browse\nroot-level via api");
});
