/**
 * Durable state management for skill-sync state, scoped per repo.
 */
export class SkillStorage {
    ctx;
    repoSlug;
    constructor(ctx, repoSlug) {
        this.ctx = ctx;
        this.repoSlug = repoSlug;
    }
    async getState() {
        const key = `skill-downloader/${this.repoSlug}`;
        const raw = await this.ctx.storage.get(key);
        if (!raw)
            return null;
        const obj = raw;
        const skillsMap = new Map(obj.skills || []);
        return {
            repoUrl: obj.repoUrl ?? "",
            lastFetchedAt: obj.lastFetchedAt,
            lastReleaseTag: obj.lastReleaseTag,
            skills: skillsMap,
        };
    }
    async setState(state) {
        const key = `skill-downloader/${this.repoSlug}`;
        // Convert Map to array for JSON storage
        const skillsArray = Array.from(state.skills.entries());
        const payload = {
            repoUrl: state.repoUrl,
            lastFetchedAt: state.lastFetchedAt,
            lastReleaseTag: state.lastReleaseTag,
            skills: skillsArray,
        };
        await this.ctx.storage.set(key, payload);
    }
    async removeState() {
        const key = `skill-downloader/${this.repoSlug}`;
        await this.ctx.storage.remove(key);
    }
}
