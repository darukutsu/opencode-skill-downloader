// In-process fake GitHub: tarball archive endpoint, Contents API, git-trees,
// raw files and rate_limit. Fixtures are mutable between sync runs so tests
// can simulate an upstream skill being upgraded or removed.
//
// NOTE: github.ts requests Contents/raw paths fully URL-encoded
// (encodeURIComponent("skills/foo") === "skills%2Ffoo"), so routes decode
// the remainder of the path instead of splitting on "/".

import http from "node:http";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { buildTar } from "./tar.mjs";

/** GitHub blob sha: sha1 of "blob <len>\0<content>". */
export function blobSha(content) {
  return createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createMockGitHub() {
  // slug -> { branch, files: Map<path, content>, tarballStatus }
  const repos = new Map();
  const requests = [];

  function setRepo(slug, { branch = "main", files = {}, tarballStatus = 200 } = {}) {
    repos.set(slug, { branch, files: new Map(Object.entries(files)), tarballStatus });
  }

  function listingItem(repo, path, isFile) {
    const name = path.split("/").pop();
    return {
      name,
      path,
      type: isFile ? "file" : "dir",
      sha: isFile ? blobSha(repo.files.get(path)) : createHash("sha1").update(path).digest("hex"),
      download_url: `https://raw.githubusercontent.com/${path}`,
    };
  }

  /** Immediate children of `dir` ("" = root) derived from the file map. */
  function children(repo, dir) {
    const prefix = dir ? `${dir}/` : "";
    const seen = new Map(); // head segment -> full child path
    for (const path of repo.files.keys()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const head = rest.split("/")[0];
      if (!seen.has(head)) seen.set(head, `${prefix}${head}`);
    }
    return [...seen.values()].map((full) => listingItem(repo, full, repo.files.has(full)));
  }

  function handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname, search: url.search });
    const pathname = url.pathname;

    // rate_limit
    if (pathname === "/api/rate_limit") {
      return json(res, 200, { rate: { limit: 5000, remaining: 4999, reset: Math.floor(Date.now() / 1000) + 3600 } });
    }

    // Contents API: /api/repos/{owner}/{repo}/contents/{encoded-path}
    let m = pathname.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/contents\/(.*)$/);
    if (m) {
      const repo = repos.get(`${m[1]}/${m[2]}`);
      if (!repo) return json(res, 404, { message: "Not Found" });
      const path = decodeURIComponent(m[3]);
      if (repo.files.has(path)) return json(res, 200, listingItem(repo, path, true));
      const kids = path === "" ? children(repo, "") : children(repo, path);
      if (kids.length === 0) return json(res, 404, { message: "Not Found" });
      return json(res, 200, kids);
    }

    // git trees: /api/repos/{owner}/{repo}/git/trees/{branch}
    m = pathname.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^/?]+)/);
    if (m) {
      const repo = repos.get(`${m[1]}/${m[2]}`);
      if (!repo) return json(res, 404, { message: "Not Found" });
      return json(res, 200, {
        tree: [...repo.files.entries()].map(([path, content]) => ({ path, type: "blob", sha: blobSha(content) })),
        truncated: false,
      });
    }

    // Archive: /{owner}/{repo}/archive/refs/heads/{branch}.tar.gz
    m = pathname.match(/^\/([^/]+)\/([^/]+)\/archive\/refs\/heads\/(.+)\.tar\.gz$/);
    if (m) {
      const repo = repos.get(`${m[1]}/${m[2]}`);
      if (!repo || repo.tarballStatus !== 200) return json(res, 404, { message: "Not Found" });
      const tar = buildTar(Object.fromEntries(repo.files), `${m[2]}-${decodeURIComponent(m[3])}/`);
      res.writeHead(200, { "content-type": "application/gzip" });
      return res.end(gzipSync(tar));
    }

    // Raw: /raw/{owner}/{repo}/{branch}/{encoded-path}
    m = pathname.match(/^\/raw\/([^/]+)\/([^/]+)\/([^/]+)\/(.*)$/);
    if (m) {
      const repo = repos.get(`${m[1]}/${m[2]}`);
      const content = repo?.files.get(decodeURIComponent(m[4]));
      if (content === undefined) return json(res, 404, { message: "Not Found" });
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(content);
    }

    return json(res, 404, { message: `unhandled mock route: ${pathname}` });
  }

  const server = http.createServer(handle);

  return {
    repos,
    requests,
    setRepo,
    listen: () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port))),
    close: () => new Promise((resolve) => server.close(resolve)),
    requestCount: () => requests.length,
  };
}

/**
 * Patch globalThis.fetch so github.com / api.github.com /
 * raw.githubusercontent.com requests hit the local mock server instead.
 * Must be installed before importing dist/sync.js or dist/github.js.
 */
export function installFetchShim(port) {
  const realFetch = globalThis.fetch;
  const base = `http://127.0.0.1:${port}`;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const u = new URL(url);
    let rewritten;
    if (u.hostname === "github.com") rewritten = `${base}${u.pathname}${u.search}`;
    else if (u.hostname === "api.github.com") rewritten = `${base}/api${u.pathname}${u.search}`;
    else if (u.hostname === "raw.githubusercontent.com") rewritten = `${base}/raw${u.pathname}${u.search}`;
    else return realFetch(input, init);
    return realFetch(rewritten, init);
  };
}
