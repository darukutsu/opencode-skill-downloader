# skill-downloader

Tries to universally download skills from online repositories, to your `$OPENCODE_CONFIG/skills` directory.

## Installation

Install it as a package plugin:

```sh
opencode plugin add @darukutsu/skill-downloader@latest
```

Or declare it in `opencode.jsonc`:

```jsonc
  "plugins": [
    {
      "package": "@darukutsu/skill-downloader",
    }
  ],
```

## Configuration

```jsonc
  "plugins": [
    {
      "package": "@darukutsu/skill-downloader",
      "options": {
        // optional — only needed for private repos.
        // public repos sync via a single tarball download per repo, no GitHub API key required
        "githubToken": "{env:GITHUB_ACCESS_TOKEN}",
        // optional — repos synced more recently than this are re-registered
        // from local disk on startup instead of re-downloading (default: 900000 = 15 min)
        "minSyncIntervalMs": 900000,
        // optional — max repos synced concurrently on startup (default: 3)
        "syncConcurrency": 3
      }
    }
  ],
  "skills": [
    // only github urls for now, some examples:
    "https://github.com/mattpocock/skills",
    "https://github.com/mukul975/anthropic-cybersecurity-skills",
    "https://github.com/anthropics/skills",
    "https://github.com/cursor/plugins"
  ],
```

## Usage

```text
/skills-refresh
```

Forces a full sync of all configured repositories, bypassing the
freshness check. Works from the home screen or inside a session; the
result is shown as a toast.

## How it works

Each configured repo is synced with **one tarball download** from GitHub's archive
endpoint (`github.com/<owner>/<repo>/archive/...`, served by codeload.github.com).
That endpoint is not subject to the REST API rate limit, so:

- **no GitHub API key needed** for public repos — even huge ones (800+ skills sync in ~1s)
- **zero GitHub API calls** per sync; the old Contents-API path (1 call per directory
  - 1 per skill, quickly burning the 60/hr unauthenticated limit) is only used as a
  fallback when the tarball is unavailable (e.g. private repo, bad branch)
- change detection uses a SHA-256 hash of each `SKILL.md`, stored in plugin state —
  unchanged skills are skipped on re-sync
- opening a new directory is fast: within `minSyncIntervalMs` of the last sync,
  skills are re-registered from the local skills directory with no network
  request. `/skills-refresh` (or setting `minSyncIntervalMs: 0`) forces a full sync.

### Where skills are discovered

Skills are found in a repo under either layout:

- **Standard** — `SKILL.md` files inside a top-level `skills/` or `.agents/` directory
  (up to 5 levels deep), plus an optional root `skills.md` index.
- **Root-level** — each top-level directory is itself a skill: `<dir>/SKILL.md`
  (e.g. [garrytan/gstack](https://github.com/garrytan/gstack)).
- **Marketplace** — repos like [cursor/plugins](https://github.com/cursor/plugins) have no
  top-level `skills/` dir; each plugin is its own directory holding `skills/<skill>/SKILL.md`.
  These are auto-detected (skills registered as `<plugin>/<skill>`, e.g. `teaching/create-learning-path`).
  The API fallback path uses a single recursive git-trees call for these, so they work
  without a token too.

## Alternatives

[skills](https://www.npmjs.com/package/skills)\
[skillhub](https://github.com/iflytek/skillhub) or any other skill registry so you don't need to use this at all

## Disclaimer

This project was initially written by using mudler/Qwen3.6-35B-A3B-uncensored-heretic-APEX-GGUF on AMD xtx7900 context 256k around 5GB on RAM.
Later qwen4-35b-a3b-ud-iq4_xs was use for minor fixes.
And currently Muse-Glimmer-1.5-30B-UD-Q4_K_XL for npm packaging/github and stuff ongoing.

Total consumed context was around 70k for initial plan, 200k on implementing first fully functional prototype. Took around 30 minutes.
Then catching bugs and invention of newer ones... lots of compressed context (2MB exported history) and around 2-3hours of doom-scrolling youtube.
This served me as POC whether smaller selfhosted models are good enough for my usecase, ofc would probably oneshot this with frontier models...

I tested only these repositories you see in configuration step, but should work with others.

I don't understand typescript at all.
I don't plan to maintain this, adding features, unless beneficial to me. I'm open to pull-requests, or fork it.

Might clutter `.local/share/opencode/log/opencode.log`. Debug logging is off by default; set `OPENCODE_SKILL_DOWNLOADER_DEBUG=1` to write `/tmp/opencode-skill-downloader-debug.log`, untested for Windows environment.

Hopefully one day, opencode will integrate similar capability into their `skills:` config entry
