import type { GitHubContentItem, GitHubRelease, GitHubRepoInfo, DiscoveredSkill } from "./types";
import { MAX_MARKETPLACE_DEPTH } from "./tarball.js";
import { debugLog } from "./debug.js";

const USER_AGENT = "OpenCode-Skill-Downloader";

// Track 403 rate limits per repo to stop burning through 60/hr unauthenticated limit
export const _rateLimitedRepos = new Set<string>();
export const _retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Clear pending retry timer for a repo.
 */
function clearRetryTimer(repoSlug: string): void {
  const timer = _retryTimers.get(repoSlug);
  if (timer) {
    clearTimeout(timer);
    _retryTimers.delete(repoSlug);
  }
}

/**
 * Schedule a retry for a rate-limited repo once the rate limit resets.
 */
function scheduleRetry(repoSlug: string, resetTime: number): void {
  clearRetryTimer(repoSlug);
  const waitMs = Math.max(0, resetTime - Date.now() / 1000) * 1000 + 1000; // +1s buffer
  _retryTimers.set(repoSlug, setTimeout(() => {
    _rateLimitedRepos.delete(repoSlug);
    _retryTimers.delete(repoSlug);
    console.log(`[skill-downloader] Rate limit reset for ${repoSlug}, retrying.`);
  }, waitMs));
  debugLog(`Scheduled retry for ${repoSlug} in ${Math.round(waitMs / 1000)}s (reset at ${new Date(resetTime * 1000).toISOString()})`);
}

/**
 * Parse a GitHub URL into owner/repo/branch components.
 * Supports:
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo/tree/branch
 *   git@github.com:owner/repo.git
 *   owner/repo
 */
export function parseGitHubUrl(url: string): GitHubRepoInfo | null {
  // SSH format: git@github.com:owner/repo.git
  const sshMatch = url.match(/^git@github\.com:([^/]+)\/([^/.]+)(?:\.git)?$/);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2], branch: "main" };
  }

  // Shorthand: owner/repo
  const shorthandMatch = url.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/);
  if (shorthandMatch) {
    return { owner: shorthandMatch[1], repo: shorthandMatch[2], branch: "main" };
  }

  // Full URL: https://github.com/owner/repo or with /tree/branch
  const urlMatch = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)(?:\/tree\/([^/]+))?/);
  if (urlMatch) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      branch: urlMatch[3] || "main",
    };
  }

  return null;
}

/**
 * Build request headers with optional auth token.
 */
function buildHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Check if a 403 response is a rate limit (X-RateLimit-Remaining: 0) or an auth error.
 */
async function isRateLimit(resp: Response): Promise<boolean> {
  if (resp.status !== 403) return false;
  const remaining = resp.headers.get("X-RateLimit-Remaining");
  if (remaining !== null) {
    return parseInt(remaining, 10) === 0;
  }
  // No header — assume rate limit to be safe
  return true;
}

/**
 * Retry logic: try token first, then fall back to unauthenticated if rate-limited (403).
 * Rate-limit tracking: stops making requests after confirmed rate limit to avoid burning 60/hr limit.
 */
async function withFallbackRetry<T>(
  fn: (token: string | undefined) => Promise<{ ok: boolean; status: number; data: T; resp?: Response }>,
  token: string | undefined,
  repoSlug: string,
  operation: string,
): Promise<T | null> {
  // 1. Try with token first (higher rate limit: 5000/hr vs 60/hr)
  if (token) {
    const authResult = await fn(token);
    debugLog(`withFallbackRetry: ${repoSlug} ${operation} auth-first status=${authResult.status} ok=${authResult.ok}`);
    if (authResult.ok) {
      return authResult.data;
    }
    // Token failed — check if it's rate limit or auth error
    if (authResult.status === 403) {
      const rateLimited = authResult.resp ? await isRateLimit(authResult.resp) : true;
      if (rateLimited) {
        debugLog(`withFallbackRetry: ${repoSlug} ${operation} auth rate-limited, falling back to unauth`);
        // Schedule auto-retry when rate limit resets
        const resetHeader = authResult.resp?.headers.get("X-RateLimit-Reset");
        if (resetHeader) {
          const resetTime = parseInt(resetHeader, 10);
          scheduleRetry(repoSlug, resetTime);
        }
      } else {
        debugLog(`withFallbackRetry: ${repoSlug} ${operation} auth 403 but rate limit remaining > 0 — token likely invalid`);
        console.log(`[skill-downloader] Token appears invalid for ${repoSlug} ${operation} (HTTP 403, rate limit remaining > 0). Trying unauthenticated.`);
      }
    } else if (authResult.status === 401) {
      console.log(`[skill-downloader] Token auth failed for ${repoSlug} ${operation} (HTTP 401), trying unauthenticated.`);
    }
  }

  // 2. Fallback to unauthenticated
  const unauthResult = await fn(undefined);
  debugLog(`withFallbackRetry: ${repoSlug} ${operation} unauth status=${unauthResult.status} ok=${unauthResult.ok}`);
  if (unauthResult.ok) {
    return unauthResult.data;
  }

  // Mark repo as rate-limited on confirmed 403 to stop burning through 60/hr
  if (unauthResult.status === 403) {
    const rateLimited = unauthResult.resp ? await isRateLimit(unauthResult.resp) : true;
    if (rateLimited) {
      _rateLimitedRepos.add(repoSlug);
      // Schedule auto-retry when rate limit resets
      const resetHeader = unauthResult.resp?.headers.get("X-RateLimit-Reset");
      if (resetHeader) {
        const resetTime = parseInt(resetHeader, 10);
        scheduleRetry(repoSlug, resetTime);
      }
      console.log(`[skill-downloader] Rate limited (403) for ${repoSlug}, retrying at reset.`);
    } else {
      console.log(`[skill-downloader] Unauthenticated request returned 403 for ${repoSlug} (rate limit remaining > 0), skipping.`);
    }
  }

  // Both failed
  return null;
}

/**
 * Fetch rate limit status from GitHub API.
 */
export async function getRateLimit(token?: string): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch("https://api.github.com/rate_limit", {
      headers: buildHeaders(token),
      signal: controller.signal,
    });
    if (resp.ok) {
      return (await resp.json()) as any;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch the latest release for a repo via GitHub API.
 */
export async function getLatestRelease(
  owner: string,
  repo: string,
  token?: string,
): Promise<GitHubRelease | null> {
  const repoSlug = `${owner}/${repo}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const result = await withFallbackRetry(
      async (t) => {
        const resp = await fetch(
          `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
          {
            headers: buildHeaders(t),
            signal: controller.signal,
          },
        );
        if (resp.ok) {
          const data = (await resp.json()) as GitHubRelease;
          return { ok: true, status: resp.status, data, resp };
        }
        return { ok: false, status: resp.status, data: null as unknown as GitHubRelease, resp };
      },
      token,
      repoSlug,
      "getLatestRelease",
    );

    return result;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch directory contents from a repo via GitHub Contents API.
 */
export async function getContents(
  owner: string,
  repo: string,
  path: string,
  branch: string,
  token?: string,
): Promise<GitHubContentItem[]> {
  const repoSlug = `${owner}/${repo}`;
  debugLog(`getContents ENTER: ${repoSlug} path=${path}`);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const result = await withFallbackRetry(
      async (t) => {
        const resp = await fetch(
          `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`,
          {
            headers: buildHeaders(t),
            signal: controller.signal,
          },
        );
        if (resp.ok) {
          const rawData = await resp.json();
          // GitHub returns a single object for file paths, array for directory paths
          const data = Array.isArray(rawData) ? rawData : [rawData];
          return { ok: true, status: resp.status, data, resp };
        }
        return { ok: false, status: resp.status, data: [] as GitHubContentItem[], resp };
      },
      token,
      repoSlug,
      `getContents(${path})`,
    );

    return result ?? [];
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch raw file content from a repo.
 */
export async function getRawFile(
  owner: string,
  repo: string,
  path: string,
  branch: string,
  token?: string,
): Promise<string> {
  const repoSlug = `${owner}/${repo}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const result = await withFallbackRetry(
      async (t) => {
        const headers: Record<string, string> = {
          "User-Agent": USER_AGENT,
        };
        if (t) {
          headers["Authorization"] = `Bearer ${t}`;
        }
        const resp = await fetch(
          `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(branch)}/${encodeURIComponent(path)}`,
          {
            headers,
            signal: controller.signal,
          },
        );
        if (resp.ok) {
          const data = await resp.text();
          return { ok: true, status: resp.status, data, resp };
        }
        return { ok: false, status: resp.status, data: "", resp };
      },
      token,
      repoSlug,
      `getRawFile(${path})`,
    );

    return result ?? "";
  } catch {
    return "";
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Recursively discover SKILL.md files in a directory tree.
 * Returns each file with the blob sha from its directory listing, so the
 * caller doesn't need one extra getContents call per file.
 * Subdirectories are explored concurrently.
 */
async function findSkillMdFiles(
  owner: string,
  repo: string,
  dirPath: string,
  branch: string,
  token?: string,
  depth: number = 0,
): Promise<DiscoveredSkill[]> {
  const items = await getContents(owner, repo, dirPath, branch, token);
  if (items.length === 0) return [];

  const results: DiscoveredSkill[] = [];
  const dirsToExplore: string[] = [];

  for (const item of items) {
    if (item.type === "file" && item.name.toLowerCase() === "skill.md") {
      const fullPath = dirPath ? `${dirPath}/${item.name}` : item.name;
      results.push({ path: fullPath, isDirectory: false, sha: item.sha });
    } else if (item.type === "dir" && depth < 5) {
      const subPath = dirPath ? `${dirPath}/${item.name}` : item.name;
      dirsToExplore.push(subPath);
    }
  }

  const subResults = await Promise.all(
    dirsToExplore.map((subPath) => findSkillMdFiles(owner, repo, subPath, branch, token, depth + 1)),
  );
  for (const sub of subResults) results.push(...sub);
  return results;
}

/**
 * Marketplace fallback (e.g. cursor/plugins): repos with no top-level skills/
 * or .agents/ dir, where skills live at <plugin>/skills/<skill>/SKILL.md.
 * One recursive git-trees call finds them all — no per-file API calls.
 * Returns blob shas from the tree response; content is fetched later by sync.
 */
interface GitTreeItem {
  path?: string;
  type?: string;
  sha?: string;
}
interface GitTreeResponse {
  tree?: GitTreeItem[];
  truncated?: boolean;
}

async function discoverMarketplaceSkills(
  owner: string,
  repo: string,
  branch: string,
  token?: string,
): Promise<DiscoveredSkill[]> {
  const repoSlug = `${owner}/${repo}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const result = await withFallbackRetry<GitTreeResponse | null>(
      async (t) => {
        const resp = await fetch(
          `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
          { headers: buildHeaders(t), signal: controller.signal },
        );
        if (resp.ok) {
          const data = (await resp.json()) as GitTreeResponse;
          return { ok: true, status: resp.status, data, resp };
        }
        return {
          ok: false,
          status: resp.status,
          data: null,
          resp,
        };
      },
      token,
      repoSlug,
      "git/trees(recursive)",
    );

    if (!result || !Array.isArray(result.tree)) return [];
    if (result.truncated) {
      debugLog(`discoverMarketplaceSkills: ${repoSlug} tree truncated (repo too large), results may be incomplete`);
    }

    const results: DiscoveredSkill[] = [];
    for (const item of result.tree) {
      if (item.type !== "blob" || !item.path || !item.sha) continue;
      const segments = item.path.split("/");
      if (segments[segments.length - 1].toLowerCase() !== "skill.md") continue;
      if (segments.length - 1 > MAX_MARKETPLACE_DEPTH) continue;
      const hasContainer = segments
        .slice(0, -1)
        .some((s) => s === "skills" || s === ".agents");
      if (!hasContainer) continue;
      results.push({ path: item.path, isDirectory: false, sha: item.sha });
    }
    debugLog(`discoverMarketplaceSkills: ${repoSlug} found ${results.length} marketplace skills`);
    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Root-level layout (e.g. garrytan/gstack): each top-level directory is
 * itself a skill, <dir>/SKILL.md. One listing per top-level dir, in parallel.
 * Mirrors the tarball path; a bare root SKILL.md is ignored.
 */
async function discoverRootLevelSkills(
  owner: string,
  repo: string,
  branch: string,
  rootItems: GitHubContentItem[],
  token?: string,
): Promise<DiscoveredSkill[]> {
  // Skip skills/ and .agents/: already covered by the candidate scan.
  const dirs = rootItems.filter((i) => i.type === "dir" && i.name !== "skills" && i.name !== ".agents");
  const found = await Promise.all(
    dirs.map(async (dir) => {
      const items = await getContents(owner, repo, dir.name, branch, token);
      const file = items.find((i) => i.type === "file" && i.name.toLowerCase() === "skill.md");
      return file ? { path: `${dir.name}/${file.name}`, isDirectory: false, sha: file.sha } : null;
    }),
  );
  return found.filter((s): s is DiscoveredSkill => s !== null);
}

/**
 * Discover skill directories in a repo.
 * Checks skills/, .agents/, root-level <dir>/SKILL.md, and root skills.md.
 * If neither candidate dir exists, falls back to a recursive git-trees scan
 * for marketplace layouts (e.g. cursor/plugins).
 * Returns items with their GitHub sha for change detection.
 */
export async function discoverSkills(
  owner: string,
  repo: string,
  branch: string,
  token?: string,
): Promise<DiscoveredSkill[]> {
  const repoSlug = `${owner}/${repo}`;
  debugLog(`discoverSkills ENTER: ${repoSlug}`);

  // Candidate trees and the root listing are independent: fetch concurrently.
  // findSkillMdFiles fetches its own root listing, so no pre-check fetch.
  const [candidateResults, rootItems] = await Promise.all([
    Promise.all(["skills", ".agents"].map(async (candidate) => {
      const found = await findSkillMdFiles(owner, repo, candidate, branch, token);
      debugLog(`discoverSkills: ${repoSlug} ${candidate} found ${found.length} SKILL.md files`);
      return found;
    })),
    getContents(owner, repo, "", branch, token),
  ]);
  const results = candidateResults.flat();

  // Root-level <dir>/SKILL.md skills (e.g. garrytan/gstack), unconditional.
  const rootLevel = await discoverRootLevelSkills(owner, repo, branch, rootItems, token);
  debugLog(`discoverSkills: ${repoSlug} root-level found ${rootLevel.length} SKILL.md files`);
  results.push(...rootLevel);

  // Marketplace fallback (e.g. cursor/plugins): no top-level skills/ or .agents/
  // found — one recursive git-trees call scans for <plugin>/skills/<skill>/SKILL.md.
  if (candidateResults.flat().length === 0) {
    const marketplace = await discoverMarketplaceSkills(owner, repo, branch, token);
    results.push(...marketplace);
  }

  debugLog(`discoverSkills: ${repoSlug} getContents(root) returned ${rootItems.length} items`);
  for (const item of rootItems) {
    if (item.type === "file" && item.name.toLowerCase() === "skills.md") {
      results.push({ path: "skills.md", isDirectory: false, sha: item.sha });
    }
  }

  debugLog(`discoverSkills: ${repoSlug} total results: ${results.length}`);
  return results;
}

/**
 * Extract a skill description from SKILL.md content.
 * First line after # heading or first paragraph.
 */
export function extractDescription(content: string, name: string): string {
  // Try first line after # heading
  const headingMatch = content.match(/^#\s+(.+)$/m);
  if (headingMatch) {
    const line = headingMatch[1].trim();
    if (line.length > 0 && line.length < 200) return line;
  }

  // Try first paragraph
  const paragraphMatch = content.match(/^\n?(.+?)(?=\n\n|\n#|$)/s);
  if (paragraphMatch) {
    const line = paragraphMatch[1].trim();
    if (line.length > 0 && line.length < 200) return line;
  }

  return name;
}
