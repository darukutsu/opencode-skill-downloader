import { Skill } from "@opencode/plugin";
import { getRawFile, discoverSkills, extractDescription, getRateLimit, } from "./github.js";
import { discoverSkillsViaTarball } from "./tarball.js";
import { getLogPath, getSkillsDir, join } from "./paths.js";
import { appendFileSync } from "fs";
import { mkdirSync, writeFileSync, existsSync } from "fs";
const SKILL_ROOT = getSkillsDir();
const LOG_PATH = getLogPath();
/**
 * Write a skill's SKILL.md to the local skills directory.
 */
function writeSkillToDisk(repoSlug, skillName, content) {
    const skillDir = join(SKILL_ROOT, repoSlug, skillName);
    mkdirSync(skillDir, { recursive: true });
    const filePath = join(skillDir, "SKILL.md");
    writeFileSync(filePath, content, "utf-8");
    return filePath;
}
/**
 * Sync skills from a GitHub repo to local storage and register them.
 */
export async function syncSkills(ctx, repoInfo, storage, options) {
    const { owner, repo, branch } = repoInfo;
    const repoSlug = `${owner}/${repo}`;
    const errors = [];
    let downloaded = 0;
    let updated = 0;
    appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug}, branch=${branch}\n`);
    try {
        // Step 2: Discover skill directories.
        // Prefer a single tarball download (GitHub archive endpoint — not rate limited,
        // works without a token). Fall back to the Contents API only if that fails
        // (private repo, bad branch, network error).
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} calling discoverSkillsViaTarball\n`);
        let tarballSkills = null;
        try {
            tarballSkills = await discoverSkillsViaTarball(owner, repo, branch, options.githubToken);
        }
        catch {
            tarballSkills = null;
        }
        let skillPaths;
        if (tarballSkills !== null) {
            skillPaths = tarballSkills;
        }
        else {
            appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} tarball unavailable, falling back to API\n`);
            console.log(`[skill-downloader] Tarball unavailable for ${repoSlug}, falling back to GitHub API (may be rate limited without a token)`);
            appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} calling discoverSkills\n`);
            skillPaths = await discoverSkills(owner, repo, branch, options.githubToken);
        }
        const viaApi = tarballSkills === null;
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} discovery returned ${skillPaths.length} paths (viaApi=${viaApi})\n`);
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} IMMEDIATELY AFTER discoverSkills\n`);
        // Log rate limit status (API path only — tarball path makes zero API calls)
        if (viaApi) {
            appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step0: checking rate limit\n`);
            const rateLimit = await getRateLimit(options.githubToken);
            appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step0: rateLimit=${rateLimit ? 'set' : 'null'}\n`);
            if (rateLimit) {
                const rl = rateLimit;
                appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} rateLimit raw keys: ${Object.keys(rl).join(',')}\n`);
                appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} rateLimit.rate: ${JSON.stringify(rl.rate)}\n`);
                const core = rl?.rate?.core ?? rl?.core;
                if (core) {
                    const msg = `[skill-downloader] Rate limit: core ${core.remaining}/${core.limit} (reset: ${new Date(core.reset * 1000).toISOString()})`;
                    console.log(msg);
                    appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] ${msg}\n`);
                    // Also write to opencode log for user visibility
                    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`);
                }
                else {
                    appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} core is undefined, skipping rate limit log\n`);
                }
            }
        }
        // Step 1: Get existing state
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step1: get existing state\n`);
        const existingState = await storage.getState();
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step1: existingState=${existingState ? 'set' : 'null'}\n`);
        const existingSkills = existingState?.skills || new Map();
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step1: existingSkills.size=${existingSkills.size}\n`);
        // If no skills stored yet (first run), do full download
        if (existingSkills.size === 0) {
            appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} first run, full download\n`);
        }
        if (skillPaths.length === 0) {
            console.log(`[skill-downloader] No skills found in ${repoSlug}`);
            appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} early return: no skill paths\n`);
            return { downloaded: 0, updated: 0, errors: [] };
        }
        console.log(`[skill-downloader] Found ${skillPaths.length} skill entries in ${repoSlug}`);
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step2: processing ${skillPaths.length} skills\n`);
        // Step 3: For each discovered skill, check if it needs download/update
        const newSkills = new Map();
        const seenNames = new Set();
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step2: loop start, newSkills=${newSkills.size}\n`);
        for (const skillPath of skillPaths) {
            appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} loop iteration: skillPath=${skillPath.path}\n`);
            try {
                // Extract skill name and path
                let skillMdPath;
                let skillName;
                if (skillPath.path === "skills.md") {
                    skillName = "skills";
                    skillMdPath = "skills.md";
                }
                else if (skillPath.path.endsWith("/SKILL.md")) {
                    skillMdPath = skillPath.path;
                    // Skill name = repo-relative path minus SKILL.md and any skills/ or
                    // .agents/ container segments. Identical to the old rule for top-level
                    // layouts (skills/engineering/ask-matt -> engineering/ask-matt), and
                    // keeps marketplace layouts unique per plugin
                    // (teaching/skills/create-learning-path -> teaching/create-learning-path).
                    const parts = skillPath.path.split("/").slice(0, -1);
                    const nameParts = parts.filter((p) => p !== "skills" && p !== ".agents");
                    skillName = nameParts.length > 0 ? nameParts.join("/") : parts.join("/");
                }
                else {
                    skillName = skillPath.path.split("/").pop() || skillPath.path;
                    skillMdPath = `${skillPath.path}/SKILL.md`;
                }
                seenNames.add(skillName);
                // Check if skill exists locally with matching sha AND the file is actually on disk.
                // State can claim a skill is current while the file is missing (dir deleted,
                // first run on a new machine, etc.) — in that case re-download (self-healing).
                const existing = existingSkills.get(skillName);
                const fileMissing = existing !== undefined && !existsSync(existing.path);
                if (existing && existing.sha === skillPath.sha && !fileMissing) {
                    // Already up to date, skip
                    appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} skip ${skillName} (sha match)\n`);
                    continue;
                }
                if (fileMissing) {
                    appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} sha match but file missing, re-downloading ${skillName}\n`);
                }
                // Fetch content (tarball discovery already includes it — no extra request needed)
                let content = skillPath.content;
                if (!content) {
                    appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} getRawFile ${skillName}\n`);
                    content = await getRawFile(owner, repo, skillMdPath, branch, options.githubToken);
                }
                appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} getRawFile ${skillName} contentLen=${content.length}\n`);
                if (!content) {
                    console.log(`[skill-downloader] No SKILL.md in ${skillPath.path}, skipping`);
                    appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} empty content ${skillName}\n`);
                    continue;
                }
                const desc = extractDescription(content, skillName);
                appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} writeSkillToDisk ${skillName}\n`);
                const fsPath = writeSkillToDisk(repoSlug, skillName, content);
                const entry = {
                    name: skillName,
                    description: desc,
                    content,
                    sha: skillPath.sha,
                    path: fsPath,
                };
                newSkills.set(skillName, entry);
                if (existing && !fileMissing) {
                    updated++;
                }
                else {
                    downloaded++;
                }
            }
            catch (err) {
                const errMsg = `Error processing ${skillPath.path}: ${err}`;
                console.log(`[skill-downloader] ${errMsg}`);
                appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} ERROR ${errMsg}\n`);
                errors.push(errMsg);
            }
        }
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} loop done: newSkills=${newSkills.size} downloaded=${downloaded} updated=${updated}\n`);
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} loop done: newSkills=${newSkills.size} downloaded=${downloaded} updated=${updated}\n`);
        // Step 4: Remove skills that no longer exist in the repo
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step4: removing old skills\n`);
        const removedSkills = [];
        for (const [name, entry] of existingSkills) {
            if (!seenNames.has(name)) {
                removedSkills.push(name);
                // Remove from editor
                await ctx.skill.transform((editor) => {
                    editor.remove(name);
                });
            }
        }
        // Step 5: Register new/updated skills via ctx.skill.transform
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step5: register ${newSkills.size} skills\n`);
        if (newSkills.size > 0) {
            await ctx.skill.transform((editor) => {
                for (const [name, entry] of newSkills) {
                    const existing = editor.get(name);
                    if (existing) {
                        editor.update(name, (skill) => {
                            skill.description = entry.description;
                            skill.content = entry.content;
                        });
                    }
                    else {
                        editor.add({
                            id: Skill.ID.make(`${repoSlug}/${name}`),
                            name: Skill.Name.make(name),
                            description: entry.description,
                            path: Skill.Info.fields.path.make(entry.path),
                            content: entry.content,
                        });
                    }
                }
            });
            await ctx.skill.reload();
        }
        // Step 6: Update storage state
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} step6: update storage\n`);
        const allSkills = new Map(existingSkills);
        for (const [name, entry] of newSkills) {
            allSkills.set(name, entry);
        }
        for (const name of removedSkills) {
            allSkills.delete(name);
        }
        await storage.setState({
            repoUrl: `https://github.com/${repoSlug}`,
            lastFetchedAt: new Date().toISOString(),
            lastReleaseTag: undefined,
            skills: allSkills,
        });
        console.log(`[skill-downloader] ${repoSlug}: ${downloaded} downloaded, ${updated} updated, ${removedSkills.length} removed`);
        appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [skill-downloader] ${repoSlug}: ${downloaded} downloaded, ${updated} updated, ${removedSkills.length} removed\n`);
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} COMPLETE\n`);
    }
    catch (err) {
        appendFileSync("/tmp/opencode-skill-downloader-debug.log", `[${new Date().toISOString()}] syncSkills: ${repoSlug} THREW ERROR: ${err}\n`);
        throw err;
    }
    return { downloaded, updated, errors };
}
