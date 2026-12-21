import {
  getRawFile,
  discoverSkills,
  extractDescription,
  getRateLimit,
} from "./github.js";
import { discoverSkillsViaTarball } from "./tarball.js";
import { SkillStorage } from "./storage.js";
import { getLogPath, getSkillsDir, join } from "./paths.js";
import { debugLog } from "./debug.js";
import type { GitHubRepoInfo, SkillEntry, SkillDownloaderOptions, DiscoveredSkill } from "./types.js";
import { appendFileSync } from "fs";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "fs";

const SKILL_ROOT = getSkillsDir();
const LOG_PATH = getLogPath();
const DEFAULT_MIN_SYNC_INTERVAL_MS = 15 * 60 * 1000;

export interface SyncResult {
  downloaded: number;
  updated: number;
  errors: string[];
  /** True when no network fetch happened (recently synced). */
  skipped: boolean;
  /** Skills to (re)register in the host, with content already loaded. */
  upserts: SkillEntry[];
  /** Skill names (not ids) that disappeared from the repo. */
  removals: string[];
}

function writeSkillToDisk(repoSlug: string, skillName: string, content: string): string {
  const skillDir = join(SKILL_ROOT, repoSlug, skillName);
  mkdirSync(skillDir, { recursive: true });
  const filePath = join(skillDir, "SKILL.md");
  writeFileSync(filePath, content, "utf-8");
  return filePath;
}

function skillNameFor(skillPath: DiscoveredSkill): { skillName: string; skillMdPath: string } {
  if (skillPath.path === "skills.md") {
    return { skillName: "skills", skillMdPath: "skills.md" };
  }
  if (skillPath.path.endsWith("/SKILL.md")) {
    // Skill name = repo-relative path minus SKILL.md and any skills/ or
    // .agents/ container segments. Top-level layouts: skills/engineering/ask-matt
    // -> engineering/ask-matt; marketplace: teaching/skills/create-learning-path
    // -> teaching/create-learning-path.
    const parts = skillPath.path.split("/").slice(0, -1);
    const nameParts = parts.filter((p) => p !== "skills" && p !== ".agents");
    return { skillName: nameParts.length > 0 ? nameParts.join("/") : parts.join("/"), skillMdPath: skillPath.path };
  }
  return { skillName: skillPath.path.split("/").pop() || skillPath.path, skillMdPath: `${skillPath.path}/SKILL.md` };
}

/**
 * Fast path for a recently-synced repo: no network at all. Re-register the
 * skills already on disk (a fresh process has no in-memory registration),
 * reading only the local SKILL.md files.
 */
async function registerFromDisk(
  repoSlug: string,
  existingSkills: Map<string, SkillEntry>,
): Promise<SkillEntry[]> {
  const upserts: SkillEntry[] = [];
  for (const [name, entry] of existingSkills) {
    if (!existsSync(entry.path)) {
      debugLog(`syncSkills: ${repoSlug} fresh, file missing on disk: ${name} (will self-heal on next sync)`);
      continue;
    }
    try {
      const content = readFileSync(entry.path, "utf-8");
      upserts.push({ ...entry, content });
    } catch (err) {
      debugLog(`syncSkills: ${repoSlug} fresh, unreadable ${name}: ${err}`);
    }
  }
  return upserts;
}

export async function syncSkills(
  repoInfo: GitHubRepoInfo,
  storage: SkillStorage,
  options: SkillDownloaderOptions,
  force = false,
): Promise<SyncResult> {
  const { owner, repo, branch } = repoInfo;
  const repoSlug = `${owner}/${repo}`;
  const empty: SyncResult = { downloaded: 0, updated: 0, errors: [], skipped: false, upserts: [], removals: [] };

  debugLog(`syncSkills: ${repoSlug}, branch=${branch}, force=${force}`);

  // State first: a fresh entry short-circuits the whole network fetch.
  const existingState = await storage.getState();
  const existingSkills = existingState?.skills || new Map<string, SkillEntry>();
  debugLog(`syncSkills: ${repoSlug} existingSkills.size=${existingSkills.size} lastFetchedAt=${existingState?.lastFetchedAt ?? "none"}`);

  const minInterval = options.minSyncIntervalMs ?? DEFAULT_MIN_SYNC_INTERVAL_MS;
  if (!force && minInterval > 0 && existingSkills.size > 0 && existingState?.lastFetchedAt) {
    const ageMs = Date.now() - Date.parse(existingState.lastFetchedAt);
    if (!Number.isNaN(ageMs) && ageMs < minInterval) {
      debugLog(`syncSkills: ${repoSlug} fresh (${Math.round(ageMs / 1000)}s < ${minInterval}ms), re-registering from disk`);
      return { ...empty, skipped: true, upserts: await registerFromDisk(repoSlug, existingSkills) };
    }
  }

  try {
    // Discover skill directories. Prefer a single tarball download (GitHub
    // archive endpoint — not rate limited, works without a token). Fall back
    // to the Contents API only if that fails (private repo, bad branch, ...).
    debugLog(`syncSkills: ${repoSlug} calling discoverSkillsViaTarball`);
    let tarballSkills: DiscoveredSkill[] | null = null;
    try {
      tarballSkills = await discoverSkillsViaTarball(owner, repo, branch, options.githubToken);
    } catch {
      tarballSkills = null;
    }

    let skillPaths: DiscoveredSkill[];
    if (tarballSkills !== null) {
      skillPaths = tarballSkills;
    } else {
      debugLog(`syncSkills: ${repoSlug} tarball unavailable, falling back to API`);
      console.log(`[skill-downloader] Tarball unavailable for ${repoSlug}, falling back to GitHub API (may be rate limited without a token)`);
      skillPaths = await discoverSkills(owner, repo, branch, options.githubToken);
    }
    const viaApi = tarballSkills === null;
    debugLog(`syncSkills: ${repoSlug} discovery returned ${skillPaths.length} paths (viaApi=${viaApi})`);

    if (viaApi) {
      const rateLimit = await getRateLimit(options.githubToken);
      if (rateLimit) {
        const core = (rateLimit as any)?.rate?.core ?? (rateLimit as any)?.core;
        if (core) {
          const msg = `[skill-downloader] Rate limit: core ${core.remaining}/${core.limit} (reset: ${new Date(core.reset * 1000).toISOString()})`;
          console.log(msg);
          appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`);
        }
      }
    }

    if (skillPaths.length === 0) {
      console.log(`[skill-downloader] No skills found in ${repoSlug}`);
      return { ...empty, errors: [] };
    }

    console.log(`[skill-downloader] Found ${skillPaths.length} skill entries in ${repoSlug}`);

    const newSkills = new Map<string, SkillEntry>();
    const seenNames = new Set<string>();
    let downloaded = 0;
    let updated = 0;

    for (const skillPath of skillPaths) {
      try {
        const { skillName, skillMdPath } = skillNameFor(skillPath);
        seenNames.add(skillName);

        // Check if skill exists locally with matching sha AND the file is
        // actually on disk. State can claim a skill is current while the
        // file is missing (dir deleted, first run on a new machine, etc.) —
        // in that case re-download (self-healing).
        const existing = existingSkills.get(skillName);
        const fileMissing = existing !== undefined && !existsSync(existing.path);
        if (existing && existing.sha === skillPath.sha && !fileMissing) {
          debugLog(`syncSkills: ${repoSlug} skip ${skillName} (sha match)`);
          continue;
        }

        // Fetch content (tarball discovery already includes it — no extra request needed)
        let content = skillPath.content;
        if (!content) {
          debugLog(`syncSkills: ${repoSlug} getRawFile ${skillName}`);
          content = await getRawFile(owner, repo, skillMdPath, branch, options.githubToken);
        }
        if (!content) {
          console.log(`[skill-downloader] No SKILL.md in ${skillPath.path}, skipping`);
          continue;
        }

        const desc = extractDescription(content, skillName);
        const fsPath = writeSkillToDisk(repoSlug, skillName, content);

        newSkills.set(skillName, { name: skillName, description: desc, content, sha: skillPath.sha, path: fsPath });
        if (existing && !fileMissing) updated++; else downloaded++;
      } catch (err) {
        const errMsg = `Error processing ${skillPath.path}: ${err}`;
        console.log(`[skill-downloader] ${errMsg}`);
        debugLog(`syncSkills: ${repoSlug} ERROR ${errMsg}`);
        empty.errors.push(errMsg);
      }
    }

    debugLog(`syncSkills: ${repoSlug} loop done: newSkills=${newSkills.size} downloaded=${downloaded} updated=${updated}`);

    // Skills that no longer exist in the repo
    const removals: string[] = [];
    for (const name of existingSkills.keys()) {
      if (!seenNames.has(name)) removals.push(name);
    }

    // Persist state (content stripped by storage.setState)
    const allSkills = new Map(existingSkills);
    for (const [name, entry] of newSkills) allSkills.set(name, entry);
    for (const name of removals) allSkills.delete(name);

    await storage.setState({
      repoUrl: `https://github.com/${repoSlug}`,
      lastFetchedAt: new Date().toISOString(),
      lastReleaseTag: undefined,
      skills: allSkills,
    });

    console.log(`[skill-downloader] ${repoSlug}: ${downloaded} downloaded, ${updated} updated, ${removals.length} removed`);
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [skill-downloader] ${repoSlug}: ${downloaded} downloaded, ${updated} updated, ${removals.length} removed\n`);
    debugLog(`syncSkills: ${repoSlug} COMPLETE`);

    return { downloaded, updated, errors: empty.errors, skipped: false, upserts: [...newSkills.values()], removals };
  } catch (err) {
    debugLog(`syncSkills: ${repoSlug} THREW ERROR: ${err}`);
    throw err;
  }
}
