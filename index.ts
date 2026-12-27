import { Plugin, Skill } from "@opencode/plugin";
import { SkillDownloaderRpc } from "./rpc.js";
import { parseGitHubUrl, _retryTimers } from "./github.js";
import { SkillStorage } from "./storage.js";
import { syncSkills, type SyncResult } from "./sync.js";
import { getConfigDir, getLogPath, join } from "./paths.js";
import { debugLog, flushDebugLog } from "./debug.js";
import type { GitHubRepoInfo, SkillDownloaderOptions } from "./types.js";
import { appendFileSync } from "fs";

// Prevent multiple setup() calls from hot-reload re-triggering sync
let _synced = false;

// Previous RPC registration, disposed before re-registering on the next
// setup() call (host reload/re-scope disposes it too, but not necessarily
// via the cleanup below).
let _rpcRegistration: { dispose: () => Promise<void> } | undefined;

/**
 * Read skills array from opencode.jsonc config file.
 * Strips JSONC comments before parsing.
 */
async function readSkillsFromConfig(): Promise<string[]> {
  const fs = await import("fs");

  const configPath = join(getConfigDir(), "opencode.jsonc");

  try {
    const raw = fs.readFileSync(configPath, "utf-8");
    // Strip JSONC comments: lines starting with // (with optional leading whitespace)
    const stripped = raw
      .split("\n")
      .map((line: string) => {
        // Remove inline comments: find // not inside strings
        let inString = false;
        let escape = false;
        let result = "";
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (inString) {
            if (escape) {
              result += ch;
              escape = false;
            } else if (ch === "\\") {
              escape = true;
              result += ch;
            } else if (ch === '"') {
              inString = false;
              result += ch;
            } else {
              result += ch;
            }
          } else {
            if (ch === '"') {
              inString = true;
              result += ch;
            } else if (ch === "/" && i + 1 < line.length && line[i + 1] === "/") {
              // Comment from here to end of line
              break;
            } else {
              result += ch;
            }
          }
        }
        return result;
      })
      .join("\n");

    const config = JSON.parse(stripped) as Record<string, unknown>;
    const skills = config.skills;
    if (!Array.isArray(skills)) return [];

    return skills.filter((s): s is string => typeof s === "string");
  } catch {
    return [];
  }
}

const SYNC_TIMEOUT_MS = 120000; // 120 seconds max — repos with 100+ dirs need time

/**
 * Apply all repos' registrations in one transform + one reload, instead of
 * one transform per removed skill and one reload per repo. Runs after the
 * parallel sync phase, so concurrent syncs can't race on ctx.skill.
 */
async function applyRegistrations(
  ctx: Plugin.Context,
  results: { repoSlug: string; result: SyncResult }[],
): Promise<void> {
  const upserts = results.flatMap(({ repoSlug, result }) =>
    result.upserts.map((entry) => ({ id: `${repoSlug}/${entry.name}`, entry })),
  );
  const removals = results.flatMap(({ repoSlug, result }) =>
    result.removals.map((name) => `${repoSlug}/${name}`),
  );
  if (upserts.length === 0 && removals.length === 0) return;

  await ctx.skill.transform((editor) => {
    for (const id of removals) editor.remove(id);
    for (const { id, entry } of upserts) {
      const existing = editor.get(id);
      if (existing) {
        editor.update(id, (skill) => {
          skill.description = entry.description;
          skill.content = entry.content ?? "";
        });
      } else {
        editor.add({
          id: Skill.ID.make(id),
          name: Skill.Name.make(entry.name),
          description: entry.description,
          path: Skill.Info.fields.path.make(entry.path),
          content: entry.content ?? "",
        });
      }
    }
  });
  await ctx.skill.reload();
}

/**
 * Perform a sync for all configured URLs. Repos are synced concurrently
 * (bounded by syncConcurrency); registration happens once afterwards.
 * Times out after SYNC_TIMEOUT_MS to prevent blocking OpenCode's main thread.
 */
async function performFullSync(
  ctx: Plugin.Context,
  urls: string[],
  options: SkillDownloaderOptions,
  force = false,
): Promise<void> {
  debugLog(`performFullSync called with ${urls.length} urls, force=${force}`);

  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      debugLog(`performFullSync TIMEOUT after ${SYNC_TIMEOUT_MS}ms`);
      console.log(`[skill-downloader] Sync timeout after ${SYNC_TIMEOUT_MS}ms, resetting sync flag for retry.`);
      resolve();
    }, SYNC_TIMEOUT_MS);
  });

  const work = (async () => {
    const parsed: { repoInfo: GitHubRepoInfo; repoSlug: string }[] = [];
    for (const url of urls) {
      const repoInfo = parseGitHubUrl(url);
      debugLog(`parsing ${url}: ${JSON.stringify(repoInfo)}`);
      if (!repoInfo) {
        debugLog(`invalid URL: ${url}`);
        console.log(`[skill-downloader] Invalid URL: ${url}, skipping`);
        continue;
      }
      parsed.push({ repoInfo, repoSlug: `${repoInfo.owner}/${repoInfo.repo}` });
    }

    // Worker pool over repos — previously strictly sequential, so total
    // startup cost was the sum of every repo's download + parse.
    const concurrency = Math.max(1, Math.min(8, options.syncConcurrency ?? 3));
    const outcomes: { repoSlug: string; result: SyncResult }[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, parsed.length) }, async () => {
        while (next < parsed.length) {
          const { repoInfo, repoSlug } = parsed[next++];
          debugLog(`SYNCING repo: ${repoSlug}`);
          console.log(`[skill-downloader] Syncing ${repoSlug}...`);
          try {
            const result = await syncSkills(repoInfo, new SkillStorage(ctx, repoSlug), options, force);
            outcomes.push({ repoSlug, result });
          } catch (err) {
            console.log(`[skill-downloader] Error syncing ${repoSlug}: ${err}`);
            debugLog(`syncSkills ERROR: ${repoSlug}: ${err}`);
          }
        }
      }),
    );

    await applyRegistrations(ctx, outcomes);
  })();

  try {
    // Race only bounds how long setup waits; `work` keeps running detached
    // (and still registers) if the timeout wins.
    await Promise.race([work, timeoutPromise]);
  } finally {
    clearTimeout(timeoutHandle); // stop phantom TIMEOUT firing 120s after a successful sync
    if (timedOut) {
      // Reset _synced so next setup() call can retry
      _synced = false;
      debugLog("_synced reset after timeout");
    }
  }
}

export default Plugin.define({
  id: "skill-downloader",
  async setup(ctx) {
    debugLog("setup called");

    const options = (ctx.options || {}) as SkillDownloaderOptions;
    let skillUrls = options.skillUrls || [];

    // githubToken: explicit option > GITHUB_TOKEN env var
    const githubToken = options.githubToken ?? process.env.GITHUB_TOKEN;

    // Never log the token — redact it
    const logOptions = {
      ...options,
      githubToken: options.githubToken ? "[redacted]" : options.githubToken,
    };
    debugLog(`options: ${JSON.stringify(logOptions)}`);
    debugLog(`skillUrls from options: ${JSON.stringify(skillUrls)}`);

    // Fallback: read from opencode.jsonc skills array
    if (skillUrls.length === 0) {
      debugLog("reading fallback config");
      const fallbackUrls = await readSkillsFromConfig();
      debugLog(`fallback urls: ${JSON.stringify(fallbackUrls)}`);
      if (fallbackUrls.length > 0) {
        skillUrls = fallbackUrls;
      }
    }

    if (skillUrls.length === 0) {
      debugLog("no skill URLs, returning");
      console.log("[skill-downloader] No skill URLs configured, exiting.");
      return;
    }

    // Expose a forced refresh over RPC for the TUI entry (./tui), which
    // registers /skills-refresh as a keymap slash command and reports via
    // toast. The sync itself stays here: it needs ctx.skill and plugin
    // storage, which the TUI context doesn't have. Registered on every
    // setup() call, before the _synced guard — the host disposes the
    // previous registration on reload/re-scope without necessarily calling
    // the cleanup below first, so an "already registered" flag would
    // permanently hide the refresh after the first reload.
    if (_rpcRegistration) {
      await _rpcRegistration.dispose().catch(() => {});
      _rpcRegistration = undefined;
    }
    _rpcRegistration = await ctx.rpc.register(SkillDownloaderRpc, {
      refresh: async () => {
        if (skillUrls.length === 0) {
          return { ok: false, message: "No skill URLs configured." };
        }
        try {
          await performFullSync(ctx, skillUrls, { ...options, githubToken }, true);
          return {
            ok: true,
            message: `Skills refresh complete (${skillUrls.length} repositories).`,
          };
        } catch (err) {
          return {
            ok: false,
            message: `Skills refresh failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    });

    // Skip re-sync on subsequent setup() calls (hot-reload dedup)
    if (_synced) {
      debugLog("already synced, skipping");
      console.log("[skill-downloader] Already synced, skipping duplicate setup() call.");
      return;
    }
    _synced = true;

    console.log(
      `[skill-downloader] Initialized with ${skillUrls.length} repository URLs.`,
    );
    debugLog(`${skillUrls.length} URLs, starting sync`);

    // Initial sync on load — fire-and-forget, don't block OpenCode startup.
    // Fresh repos (synced within minSyncIntervalMs) skip the network and
    // re-register from local disk, so opening a new directory is fast.
    (async () => {
      debugLog("Starting initial sync (fire-and-forget)");
      appendFileSync(getLogPath(), `[${new Date().toISOString()}] [skill-downloader] Starting initial sync\n`);
      await performFullSync(ctx, skillUrls, { ...options, githubToken });
      debugLog("Initial sync complete");
      appendFileSync(getLogPath(), `[${new Date().toISOString()}] [skill-downloader] Initial sync complete\n`);
      await flushDebugLog();
    })();

    // One-shot: no background polling. Plugin stops after sync.
    // User must restart OpenCode to re-download.
    return () => {
      if (_rpcRegistration) {
        void _rpcRegistration.dispose().catch(() => {});
        _rpcRegistration = undefined;
      }
      // Clear all pending rate limit retry timers
      for (const [repo, t] of _retryTimers) {
        clearTimeout(t);
      }
      _retryTimers.clear();
      void flushDebugLog();
      console.log("[skill-downloader] Plugin unloaded, timers cleaned up.");
    };
  },
});
