# Tests

Tests run against the **built** `dist/` output (the same code that ships),
so `npm test` builds first.

## Quick start

```sh
npm test        # unit + mocked sync tests (offline, ~seconds)
npm run test:live   # real GitHub tarball tests for the 5 configured repos (needs network)
```

## Layout

| File | What it covers |
|---|---|
| `unit.test.mjs` | `parseTar` (filtering, GNU long names, truncation), `discoverInTarball` (standard / `.agents` / depth / marketplace precedence / root `skills.md`), `parseGitHubUrl`, `extractDescription`, storage content-stripping, debug gating |
| `sync.test.mjs` | End-to-end `syncSkills` against a mock GitHub: first download, **upgrade to a newer version**, unchanged-skip, freshness fast path (no network), missing-file self-heal, upstream removal, Contents-API fallback when the tarball 404s |
| `live.test.mjs` | Real `fetchRepoTarball` / `discoverSkillsViaTarball` for mattpocock/skills, garrytan/gstack, mukul975/anthropic-cybersecurity-skills, anthropics/skills, cursor/plugins. Skipped unless `SKILL_DOWNLOADER_LIVE=1` |
| `helpers/tar.mjs` | Minimal tar builder for fixtures |
| `helpers/mock-github.mjs` | Fake GitHub (archive, Contents API, git-trees, raw, rate_limit) + a `fetch` shim that redirects the real client URLs to localhost |
| `helpers/run-sync.mjs` | Child process that runs one `syncSkills` call with an isolated `HOME` (required: `sync.ts` captures `HOME`-derived paths at import time) and file-backed storage |

## Mocking notes

- Fixtures are mutable between sync runs, so "upgrade" is simulated by
  changing the mock repo's `SKILL.md` content and re-syncing with
  `force: true` (bypasses the freshness gate).
- `syncSkills` appends to `~/.local/share/opencode/log/opencode.log` on
  success, so test HOMEs pre-create that directory.
- The mock decodes fully URL-encoded Contents/raw paths, matching
  `github.ts`'s use of `encodeURIComponent` on the whole path.
