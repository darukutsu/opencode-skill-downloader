import { gunzip } from "zlib";
import { createHash } from "crypto";
import { promisify } from "util";

const gunzipAsync = promisify(gunzip);
import type { DiscoveredSkill } from "./types";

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
function readTarField(buf: Buffer, offset: number, length: number): string {
  const field = buf.subarray(offset, offset + length);
  let end = field.indexOf(0);
  if (end === -1) end = field.length;
  return field.toString("utf-8", 0, end);
}

/** Parse an octal size field from a tar header. */
function readTarSize(header: Buffer): number {
  const field = readTarField(header, 124, 12).trim();
  if (!field) return 0;
  const size = parseInt(field, 8);
  return Number.isNaN(size) || size < 0 ? 0 : size;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

/**
 * Whether a repo-relative path could be a skill file worth keeping:
 * a SKILL.md within marketplace depth, or the root skills.md index.
 * Exact container/depth rules are applied later in discoverInTarball;
 * this filter just keeps non-skill files (images, code, ...) out of memory.
 */
function isSkillCandidate(path: string): boolean {
  if (path.toLowerCase() === "skills.md") return true;
  const segments = path.split("/");
  if (segments[segments.length - 1].toLowerCase() !== "skill.md") return false;
  return segments.length - 1 <= MAX_MARKETPLACE_DEPTH;
}

/**
 * Parse a tar buffer into a map of repo-relative path -> file content,
 * keeping only skill candidates. The top-level directory GitHub adds
 * (e.g. "repo-main/") is stripped. Non-candidate files are skipped without
 * copying their bytes, so a repo with megabytes of assets costs the same
 * memory as one with just SKILL.md files. Handles ustar prefix fields and
 * GNU long-name ('L') entries.
 */
export function parseTar(tar: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  let pendingLongName: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (isZeroBlock(header)) break; // end-of-archive marker

    const name = readTarField(header, 0, 100);
    const prefix = readTarField(header, 345, 155);
    const size = readTarSize(header);
    // typeflag: '0'/NUL = regular file, '5' = dir, '2' = symlink, 'L' = GNU long name, 'x'/'g' = PAX
    const typeFlag = header[156];

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) break; // truncated archive

    const entryName = pendingLongName ?? (prefix ? `${prefix}/${name}` : name);
    pendingLongName = null;

    if (typeFlag === 0x30 /* '0' */ || typeFlag === 0x00) {
      const slash = entryName.indexOf("/");
      if (slash !== -1) {
        const relative = entryName.slice(slash + 1);
        if (isSkillCandidate(relative)) {
          files.set(relative, Buffer.from(tar.subarray(dataStart, dataEnd)));
        }
      }
    } else if (typeFlag === 0x4c /* 'L' */) {
      pendingLongName = readTarField(
        Buffer.from(tar.subarray(dataStart, dataEnd)),
        0,
        size,
      );
    }
    // Everything else (dirs, symlinks, PAX headers, ...) is skipped

    // Next header starts after this entry's data, padded to a 512-byte boundary
    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  return files;
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Discover skills in a parsed tarball, mirroring the API-based discovery:
 * SKILL.md files under skills/ and .agents/ (up to 5 directory levels deep,
 * case-insensitive filename), root-level <dir>/SKILL.md (e.g. garrytan/gstack),
 * plus a root-level skills.md.
 * If neither candidate dir exists (marketplace layout, e.g. cursor/plugins),
 * falls back to scanning <plugin>/skills/<skill>/SKILL.md at any depth up to
 * MAX_MARKETPLACE_DEPTH from the repo root.
 * Returns content hashes as shas for change detection.
 */
export function discoverInTarball(files: Map<string, Buffer>): DiscoveredSkill[] {
  const standard: DiscoveredSkill[] = [];
  const rootLevel: DiscoveredSkill[] = [];
  const marketplace: DiscoveredSkill[] = [];
  let rootIndex: DiscoveredSkill | null = null;

  // Single pass over the (already skill-filtered) map. Marketplace
  // candidates are collected but only used when the standard layout
  // found nothing, preserving the previous precedence.
  for (const [path, data] of files) {
    if (path.toLowerCase() === "skills.md") {
      rootIndex = { path: "skills.md", isDirectory: false, sha: sha256(data), content: data.toString("utf-8") };
      continue;
    }
    const segments = path.split("/");
    if (segments[segments.length - 1].toLowerCase() !== "skill.md") continue;

    if (SKILL_CANDIDATES.includes(segments[0])) {
      const depth = segments.length - 2; // directory levels below the candidate dir
      if (depth <= MAX_SKILL_DEPTH) {
        standard.push({ path, isDirectory: false, sha: sha256(data), content: data.toString("utf-8") });
        continue;
      }
    }
    // Root-level layout (e.g. garrytan/gstack): each top-level directory is
    // itself a skill, <dir>/SKILL.md. Unconditional — not a fallback — so it
    // coexists with standard skills/ layouts. A bare root SKILL.md and
    // deeper non-container paths are still ignored.
    if (segments.length === 2) {
      rootLevel.push({ path, isDirectory: false, sha: sha256(data), content: data.toString("utf-8") });
      continue;
    }
    // Marketplace layout: <plugin>/skills/<skill>/SKILL.md (container segment anywhere)
    if (segments.length - 1 <= MAX_MARKETPLACE_DEPTH &&
        segments.slice(0, -1).some((s) => s === "skills" || s === ".agents")) {
      marketplace.push({ path, isDirectory: false, sha: sha256(data), content: data.toString("utf-8") });
    }
  }

  const results = [...standard, ...rootLevel];
  if (standard.length === 0) results.push(...marketplace);
  if (rootIndex) results.push(rootIndex);
  return results;
}


/**
 * Download a repo snapshot tarball and parse it into repo-relative files.
 * Uses GitHub's archive endpoint (redirects to codeload.github.com), which is
 * NOT subject to the REST API rate limit — so public repos work without a token.
 * Returns null on any failure (404, private repo, network error, oversize).
 */
export async function fetchRepoTarball(
  owner: string,
  repo: string,
  ref: string,
  token?: string,
): Promise<Map<string, Buffer> | null> {
  const url = `https://github.com/${owner}/${repo}/archive/refs/heads/${ref}.tar.gz`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TARBALL_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = { "User-Agent": USER_AGENT };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const resp = await fetch(url, { headers, signal: controller.signal });
    if (!resp.ok) return null;

    const compressed = Buffer.from(await resp.arrayBuffer());
    if (compressed.length > MAX_COMPRESSED_BYTES) return null;

    // Async gunzip runs on the thread pool instead of blocking the event
    // loop with gunzipSync on large archives.
    const tar = await gunzipAsync(compressed) as Buffer;
    if (tar.length > MAX_TAR_BYTES) return null;

    return parseTar(tar);
  } catch {
    return null;
  } finally {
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
export async function discoverSkillsViaTarball(
  owner: string,
  repo: string,
  branch: string,
  token?: string,
): Promise<DiscoveredSkill[] | null> {
  const files = await fetchRepoTarball(owner, repo, branch, token);
  if (!files) return null;
  return discoverInTarball(files);
}