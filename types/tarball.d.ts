import type { DiscoveredSkill } from "./types";
/** Marketplace repos (e.g. cursor/plugins) nest skills at <plugin>/skills/<skill>/SKILL.md
 * with no top-level skills/ dir. Max directory levels from the repo root for that scan.
 * Shared with the API fallback path in github.ts. */
export declare const MAX_MARKETPLACE_DEPTH = 6;
/**
 * Download a repo snapshot tarball and parse it into repo-relative files.
 * Uses GitHub's archive endpoint (redirects to codeload.github.com), which is
 * NOT subject to the REST API rate limit — so public repos work without a token.
 * Returns null on any failure (404, private repo, network error, oversize).
 */
export declare function fetchRepoTarball(owner: string, repo: string, ref: string, token?: string): Promise<Map<string, Buffer> | null>;
/**
 * Discover skills via a single tarball download — one HTTP request per repo,
 * zero GitHub API calls. Returns null if the tarball is unavailable
 * (private repo without valid token, bad branch, network failure), so the
 * caller can fall back to the API-based discovery.
 * An empty array means "tarball fetched, no skills found" (a success).
 */
export declare function discoverSkillsViaTarball(owner: string, repo: string, branch: string, token?: string): Promise<DiscoveredSkill[] | null>;
