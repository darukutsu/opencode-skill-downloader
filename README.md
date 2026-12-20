# skill-downloader

Tries to universally download skills from online repositories, to your `$OPENCODE_CONFIG/skills` directory.

## Installation

Install directly from GitHub, using the `darukutsu` slug:

```sh
opencode plugin add github:darukutsu/opencode-skill-downloader
```

or in `opencode.jsonc`:

```jsonc
  "plugins": [
    {
      "package": "github:darukutsu/opencode-skill-downloader",
      "options": {
        // optional — only needed for private repos.
        // public repos sync via a single tarball download per repo, no GitHub API key required
        "githubToken": "{env:GITHUB_ACCESS_TOKEN}"
      }
    }
  ],
```

Pin to a commit or tag if you want to stay put (e.g. `github:darukutsu/opencode-skill-downloader#v1.0.1`);
append `#main` to track the latest code automatically.

Source: https://github.com/darukutsu/opencode-skill-downloader

> **npm:** the package is named `@darukutsu/skill-downloader`, but publishing is parked on the
> [`npm-release`](https://github.com/darukutsu/opencode-skill-downloader/tree/npm-release) branch —
> `master` is GitHub-slug only. When that branch is active, install with
> `opencode plugin add @darukutsu/skill-downloader@latest` and pin with
> `"@darukutsu/skill-downloader@^1.0.0"`.

## Configuration

```jsonc
  "plugins": [
    {
      "package": "github:darukutsu/opencode-skill-downloader",
      "options": {
        // optional — only needed for private repos.
        // public repos sync via a single tarball download per repo, no GitHub API key required
        "githubToken": "{env:GITHUB_ACCESS_TOKEN}"
      }
    }
  ],
  "skills": [
    "https://github.com/mattpocock/skills",
    "https://github.com/mukul975/anthropic-cybersecurity-skills",
    "https://github.com/anthropics/skills",
    "https://github.com/cursor/plugins"
  ],
```

## How it works

Each configured repo is synced with **one tarball download** from GitHub's archive
endpoint (`github.com/<owner>/<repo>/archive/...`, served by codeload.github.com).
That endpoint is not subject to the REST API rate limit, so:

- **no GitHub API key needed** for public repos — even huge ones (800+ skills sync in ~1s)
- **zero GitHub API calls** per sync; the old Contents-API path (1 call per directory
  + 1 per skill, quickly burning the 60/hr unauthenticated limit) is only used as a
  fallback when the tarball is unavailable (e.g. private repo, bad branch)
- change detection uses a SHA-256 hash of each `SKILL.md`, stored in plugin state —
  unchanged skills are skipped on re-sync

### Where skills are discovered

Skills are found in a repo under either layout:

- **Standard** — `SKILL.md` files inside a top-level `skills/` or `.agents/` directory
  (up to 5 levels deep), plus an optional root `skills.md` index.
- **Marketplace** — repos like [cursor/plugins](https://github.com/cursor/plugins) have no
  top-level `skills/` dir; each plugin is its own directory holding `skills/<skill>/SKILL.md`.
  These are auto-detected (skills registered as `<plugin>/<skill>`, e.g. `teaching/create-learning-path`).
  The API fallback path uses a single recursive git-trees call for these, so they work
  without a token too.

## Alternatives

[skills](https://www.npmjs.com/package/skills)\
[skillhub](https://github.com/iflytek/skillhub) or any other skill registry so you don't need to use this at all

## Disclaimer

This project was written using mudler/Qwen3.6-35B-A3B-uncensored-heretic-APEX-GGUF on AMD xtx7900 context 256k around 5GB on RAM.
Total consumed context was around 70k for initial plan, 200k on implementing first fully functional prototype. Took around 30 minutes.
Then catching bugs and invention of newer ones... lots of compressed context (2MB exported history) and around 2-3hours of doom-scrolling youtube.
This served me as POC whether smaller selfhosted models are good enough for my usecase, ofc would probably oneshot this with frontier models...

I tested only these repositories you see in configuration step, but should work with others.

I don't understand typescript at all.
I don't plan to maintain this, adding features, unless beneficial to me. I'm open to pull-requests, or fork it.

Might clutter `.local/share/opencode/log/opencode.log`, rest of debug logs are in `/tmp/opencode-skill-downloader-debug.log`, untested for Windows environment.

Hopefully one day, opencode will integrate similar capability into their `skills:` config entry
