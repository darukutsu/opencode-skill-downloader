// Shared types between modules

export interface GitHubRepoInfo {
  owner: string;
  repo: string;
  branch: string;
}

export interface GitHubContentItem {
  name: string;
  path: string;
  type: "file" | "dir";
  download_url: string;
  sha: string;
  html_url?: string;
}

export interface DiscoveredSkill {
  path: string;
  isDirectory: boolean;
  sha: string;
  /** File content when already available (tarball discovery avoids per-file fetches). */
  content?: string;
}

export interface GitHubRelease {
  tag_name: string;
  html_url: string;
  created_at: string;
  sha?: string;
}

export interface SkillEntry {
  name: string;
  description: string;
  /** File content. Present only for freshly downloaded skills; persisted
   *  state strips it (the file on disk is the source of truth). */
  content?: string;
  sha: string;
  path: string;
}

export interface SkillState {
  repoUrl: string;
  lastFetchedAt?: string;
  lastReleaseTag?: string;
  skills: Map<string, SkillEntry>;
}

export interface SkillDownloaderOptions {
  skillUrls?: string[];
  /** Auto-refresh in background. Default: false (one-shot only). */
  autoRefresh?: false;
  refreshIntervalMs?: number;
  githubToken?: string;
  /**
   * Minimum interval between network syncs on startup. When a repo was
   * synced more recently than this, startup re-registers skills from local
   * disk instead of re-downloading the repo tarball. Default: 15 minutes.
   * Set to 0 to always check GitHub on startup. `/skills-refresh` bypasses it.
   */
  minSyncIntervalMs?: number;
  /** Max repos synced concurrently. Default: 3 (clamped 1-8). */
  syncConcurrency?: number;
}
