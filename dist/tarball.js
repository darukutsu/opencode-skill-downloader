import { gunzipSync } from "zlib";
import { createHash } from "crypto";
const USER_AGENT = "OpenCode-Skill-Downloader";
/** Safety caps so a huge/oversized archive can't eat all memory. */
const MAX_COMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_TAR_BYTES = 512 * 1024 * 1024; // 512 MB decompressed
const TARBALL_TIMEOUT_MS = 60000;
/** Same discovery rules as the API-based path. */
const MAX_SKILL_DEPTH = 5;
const SKILL_CANDIDATES = ["skills", ".agents"];
/** Marketplace repos (e.g. cursor/plugins) nest skills at <plugin>/skills/<skill>/SKILL.md
 * with no top-level skills/ dir. Max directory levels from the repo root for that scan.
 * Shared with the API fallback path in github.ts. */
export const MAX_MARKETPLACE_DEPTH = 6;
/** Read a NUL-padded ASCII field from a tar header. */
function readTarField(buf, offset, length) {
    const field = buf.subarray(offset, offset + length);
    let end = field.indexOf(0);
    if (end === -1)
        end = field.length;
    return field.toString("utf-8", 0, end);
}
/** Parse an octal size field from a tar header. */
function readTarSize(header) {
    const field = readTarField(header, 124, 12).trim();
    if (!field)
        return 0;
    const size = parseInt(field, 8);
    return Number.isNaN(size) || size < 0 ? 0 : size;
}
function isZeroBlock(block) {
    for (let i = 0; i < block.length; i++) {
        if (block[i] !== 0)
            return false;
    }
    return true;
}
/**
 * Parse a tar buffer into a map of repo-relative path -> file content.
 * The top-level directory GitHub adds (e.g. "repo-main/") is stripped.
 * Regular files are kept; dirs, symlinks, and special entries are skipped.
 * Handles ustar prefix fields and GNU long-name ('L') entries.
 */
function parseTar(tar) {
    const files = new Map();
    let offset = 0;
    let pendingLongName = null;
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        if (isZeroBlock(header))
            break; // end-of-archive marker
        const name = readTarField(header, 0, 100);
        const prefix = readTarField(header, 345, 155);
        const size = readTarSize(header);
        // typeflag: '0'/NUL = regular file, '5' = dir, '2' = symlink, 'L' = GNU long name, 'x'/'g' = PAX
        const typeFlag = header[156];
        const dataStart = offset + 512;
        const dataEnd = dataStart + size;
        if (dataEnd > tar.length)
            break; // truncated archive
        const entryName = pendingLongName ?? (prefix ? `${prefix}/${name}` : name);
        pendingLongName = null;
        if (typeFlag === 0x30 /* '0' */ || typeFlag === 0x00) {
            // Regular file: strip the top-level directory ("repo-branch/")
            const slash = entryName.indexOf("/");
            if (slash !== -1) {
                files.set(entryName.slice(slash + 1), Buffer.from(tar.subarray(dataStart, dataEnd)));
            }
        }
        else if (typeFlag === 0x4c /* 'L' */) {
            pendingLongName = readTarField(Buffer.from(tar.subarray(dataStart, dataEnd)), 0, size);
        }
        // Everything else (dirs, symlinks, PAX headers, ...) is skipped
        // Next header starts after this entry's data, padded to a 512-byte boundary
        offset = dataStart + Math.ceil(size / 512) * 512;
    }
    return files;
}
function sha256(buf) {
    return createHash("sha256").update(buf).digest("hex");
}
/**
 * Discover skills in a parsed tarball, mirroring the API-based discovery:
 * SKILL.md files under skills/ and .agents/ (up to 5 directory levels deep,
 * case-insensitive filename), plus a root-level skills.md.
 * If neither candidate dir exists (marketplace layout, e.g. cursor/plugins),
 * falls back to scanning <plugin>/skills/<skill>/SKILL.md at any depth up to
 * MAX_MARKETPLACE_DEPTH from the repo root.
 * Returns content hashes as shas for change detection.
 */
function discoverInTarball(files) {
    const results = [];
    for (const candidate of SKILL_CANDIDATES) {
        const prefix = `${candidate}/`;
        for (const [path, data] of files) {
            if (!path.startsWith(prefix))
                continue;
            const segments = path.slice(prefix.length).split("/");
            const fileName = segments[segments.length - 1];
            const depth = segments.length - 1; // directory levels below the candidate dir
            if (fileName.toLowerCase() !== "skill.md")
                continue;
            if (depth > MAX_SKILL_DEPTH)
                continue;
            results.push({
                path,
                isDirectory: false,
                sha: sha256(data),
                content: data.toString("utf-8"),
            });
        }
    }
    // Marketplace fallback: repos like cursor/plugins have no top-level skills/
    // dir — skills live at <plugin>/skills/<skill>/SKILL.md (or nested deeper).
    // Only scan when the standard candidates found nothing, so repos that already
    // work via skills/ are unaffected.
    if (results.length === 0) {
        for (const [path, data] of files) {
            const segments = path.split("/");
            const fileName = segments[segments.length - 1];
            if (fileName.toLowerCase() !== "skill.md")
                continue;
            const depth = segments.length - 1; // directory levels from repo root
            if (depth > MAX_MARKETPLACE_DEPTH)
                continue;
            // Require a skills/ or .agents/ container segment somewhere in the path
            const hasContainer = segments
                .slice(0, -1)
                .some((s) => s === "skills" || s === ".agents");
            if (!hasContainer)
                continue;
            results.push({
                path,
                isDirectory: false,
                sha: sha256(data),
                content: data.toString("utf-8"),
            });
        }
    }
    // Root-level skills.md (case-insensitive, like the API path)
    for (const [path, data] of files) {
        if (path.toLowerCase() === "skills.md") {
            results.push({
                path: "skills.md",
                isDirectory: false,
                sha: sha256(data),
                content: data.toString("utf-8"),
            });
            break;
        }
    }
    return results;
}
/**
 * Download a repo snapshot tarball and parse it into repo-relative files.
 * Uses GitHub's archive endpoint (redirects to codeload.github.com), which is
 * NOT subject to the REST API rate limit — so public repos work without a token.
 * Returns null on any failure (404, private repo, network error, oversize).
 */
export async function fetchRepoTarball(owner, repo, ref, token) {
    const url = `https://github.com/${owner}/${repo}/archive/refs/heads/${ref}.tar.gz`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TARBALL_TIMEOUT_MS);
    try {
        const headers = { "User-Agent": USER_AGENT };
        if (token) {
            headers["Authorization"] = `Bearer ${token}`;
        }
        const resp = await fetch(url, { headers, signal: controller.signal });
        if (!resp.ok)
            return null;
        const compressed = Buffer.from(await resp.arrayBuffer());
        if (compressed.length > MAX_COMPRESSED_BYTES)
            return null;
        const tar = gunzipSync(compressed);
        if (tar.length > MAX_TAR_BYTES)
            return null;
        return parseTar(tar);
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timeout);
    }
}
/**
 * Discover skills via a single tarball download — one HTTP request per repo,
 * zero GitHub API calls. Returns null if the tarball is unavailable
 * (private repo without valid token, bad branch, network failure), so the
 * caller can fall back to the API-based discovery.
 * An empty array means "tarball fetched, no skills found" (a success).
 */
export async function discoverSkillsViaTarball(owner, repo, branch, token) {
    const files = await fetchRepoTarball(owner, repo, branch, token);
    if (!files)
        return null;
    return discoverInTarball(files);
}
