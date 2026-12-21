// Live tests against real GitHub. Opt-in only:
//   npm run test:live
// (sets SKILL_DOWNLOADER_LIVE=1; plain `npm test` skips these).
// These hit github.com/codeload.github.com and make no REST API calls.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseGitHubUrl } from "../dist/github.js";
import { fetchRepoTarball, discoverSkillsViaTarball } from "../dist/tarball.js";

const LIVE = process.env.SKILL_DOWNLOADER_LIVE === "1";

const REPOS = [
  "https://github.com/mattpocock/skills",
  "https://github.com/garrytan/gstack",
  "https://github.com/mukul975/anthropic-cybersecurity-skills",
  "https://github.com/anthropics/skills",
  "https://github.com/cursor/plugins",
];

for (const url of REPOS) {
  test(`live: ${url} parses and yields a tarball`, { skip: !LIVE }, async (t) => {
    const info = parseGitHubUrl(url);
    assert.ok(info, `parseGitHubUrl(${url})`);
    const started = Date.now();
    const files = await fetchRepoTarball(info.owner, info.repo, info.branch);
    t.diagnostic(`${info.owner}/${info.repo}: ${files ? files.size : null} skill files in ${Date.now() - started}ms`);
    assert.ok(files !== null, `fetchRepoTarball(${info.owner}/${info.repo}) returned null`);
    assert.ok(files.size >= 1, "tarball contained no skill-candidate files");
  });

  test(`live: ${url} discovers skills via tarball`, { skip: !LIVE }, async (t) => {
    const info = parseGitHubUrl(url);
    const started = Date.now();
    const skills = await discoverSkillsViaTarball(info.owner, info.repo, info.branch);
    t.diagnostic(`${info.owner}/${info.repo}: ${skills?.length} skills discovered in ${Date.now() - started}ms`);
    assert.ok(Array.isArray(skills), "expected an array (null means tarball unavailable)");
    assert.ok(skills.length >= 1, "no skills discovered");
    for (const skill of skills) {
      assert.ok(/^(.*\/)?SKILL\.md$/i.test(skill.path) || skill.path.toLowerCase() === "skills.md",
        `unexpected discovered path: ${skill.path}`);
      assert.match(skill.sha, /^[0-9a-f]{64}$/, `sha should be a sha256 hex digest: ${skill.path}`);
      assert.ok(skill.content?.length > 0, `empty content: ${skill.path}`);
    }
  });
}

test("live: garrytan/gstack root-level skills are discovered", { skip: !LIVE }, async (t) => {
  const skills = await discoverSkillsViaTarball("garrytan", "gstack", "main");
  const paths = new Set(skills.map((s) => s.path));
  t.diagnostic(`gstack discovered ${skills.length} skills`);
  assert.ok(skills.length >= 70, `expected most of gstack's 77 skill files, got ${skills.length}`);
  assert.ok(paths.has("browse/SKILL.md"), "root-level browse/SKILL.md missing");
  assert.ok(paths.has("benchmark/SKILL.md"), "root-level benchmark/SKILL.md missing");
});

test("live: bad repo returns null instead of throwing", { skip: !LIVE }, async () => {
  assert.equal(await fetchRepoTarball("this-user-does-not-exist-xyz", "no-such-repo-xyz", "main"), null);
});
