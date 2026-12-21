import type { Plugin } from "@opencode/plugin";
import type { SkillEntry, SkillState } from "./types.js";

/**
 * Durable state management for skill-sync state, scoped per repo.
 */
export class SkillStorage {
  constructor(
    private ctx: Plugin.Context,
    private repoSlug: string,
  ) {}

  async getState(): Promise<SkillState | null> {
    const key = `skill-downloader/${this.repoSlug}`;
    const raw = await (this.ctx.storage as any).get(key);
    if (!raw) return null;

    const obj = raw as { repoUrl?: string; lastFetchedAt?: string; lastReleaseTag?: string; skills?: [string, SkillEntry][] };
    // Persisted entries never carry `content` (disk is the source of truth);
    // drop it if an older state still has it, so it isn't re-serialized.
    const skillsMap = new Map<string, SkillEntry>(
      (obj.skills || []).map(([name, entry]) => {
        const { content: _content, ...rest } = entry;
        return [name, rest];
      }),
    );

    return {
      repoUrl: obj.repoUrl ?? "",
      lastFetchedAt: obj.lastFetchedAt,
      lastReleaseTag: obj.lastReleaseTag,
      skills: skillsMap,
    };
  }

  async setState(state: SkillState): Promise<void> {
    const key = `skill-downloader/${this.repoSlug}`;
    // Strip `content` before persisting: storing every SKILL.md body in
    // plugin state duplicated the on-disk files and made every getState /
    // setState serialize megabytes. Disk files are re-read on demand.
    const skillsArray: [string, SkillEntry][] = Array.from(state.skills.entries(), ([name, entry]) => {
      const { content: _content, ...rest } = entry;
      return [name, rest];
    });
    const payload: Record<string, unknown> = {
      repoUrl: state.repoUrl,
      lastFetchedAt: state.lastFetchedAt,
      lastReleaseTag: state.lastReleaseTag,
      skills: skillsArray,
    };
    await (this.ctx.storage as any).set(key, payload);
  }

  async removeState(): Promise<void> {
    const key = `skill-downloader/${this.repoSlug}`;
    await (this.ctx.storage as any).remove(key);
  }
}
