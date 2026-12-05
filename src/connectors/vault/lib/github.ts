import { VaultAuthError, VaultConflictError, VaultNotFoundError } from "@/core/connector-errors";
import { fetchWithTimeout } from "@/core/fetch-utils";
import { getConfig as readConfig } from "@/core/config-facade";
import { getContextKVStore } from "@/core/request-context";
import type { KVStore } from "@/core/kv-store";
import { noteProvenance } from "./provenance";
import { assertReadableSize, decodeNoteBytes } from "./file-kind";
import { validateVaultPath, validateVaultWritePath } from "./paths";
import {
  bestSnippet,
  queryTerms,
  scoreNote,
  searchable,
  termMatches,
  type Searchable,
} from "./search-rank";
import { VaultPathKindError } from "./backend";
import type { RecentNote, SearchResult, TreeFile, VaultFile, VaultListEntry } from "./backend";
import { currentGithubTarget, fromRepoPath, toRepoPath, type GithubTarget } from "./github-target";

const GITHUB_API = "https://api.github.com";
// Phase 44 SCM-05b: 10s default preserved from prior local helper.
const FETCH_TIMEOUT = 10_000;
/** FIX-02: a raw read can carry up to 10 MB. */
const RAW_FETCH_TIMEOUT = 20_000;

/**
 * MST-01: the repository of the current call — the Memory → Storage setting
 * when a backend built from it runs the call (`withGithubTarget`), else the
 * environment, as before.
 */
function getConfig(): GithubTarget {
  const target = currentGithubTarget();
  if (target) return target;
  const pat = readConfig("GITHUB_PAT");
  const repo = readConfig("GITHUB_REPO");
  if (!pat || !repo) {
    throw new Error("Missing GITHUB_PAT or GITHUB_REPO env vars");
  }
  return { pat, repo, branch: readConfig("GITHUB_BRANCH") || "main", root: "" };
}

/** The repository of the current call (LAY-09's move set reads it too). */
export function githubTargetOfCall(): GithubTarget {
  return getConfig();
}

export function githubHeaders(pat: string): Record<string, string> {
  return headers(pat);
}

export function encodeRepoPath(path: string): string {
  return encodeURIPath(path);
}

function headers(pat: string): Record<string, string> {
  return {
    Authorization: `Bearer ${pat}`,
    Accept: "application/vnd.github.v3+json",
    "Content-Type": "application/json",
  };
}

// --- Types ---

interface GitHubContentResponse {
  path: string;
  name: string;
  sha: string;
  size: number;
  content: string;
  encoding: string;
  type: string;
}

interface GitHubDirectoryEntry {
  name: string;
  path: string;
  sha: string;
  size: number;
  type: "file" | "dir";
}

interface GitHubSearchResponse {
  total_count: number;
  items: Array<{
    name: string;
    path: string;
    sha: string;
    text_matches?: Array<{ fragment: string }>;
    repository?: { full_name?: string };
  }>;
}

interface _GitHubRepoResponse {
  id: number;
  full_name: string;
  private: boolean;
}

// --- Path validation (VLT-05: shared with the KV backend) ---

export { validateVaultPath, validateVaultWritePath };

/**
 * SEC-14: strip GitHub search qualifiers (`repo:`, `org:`, `user:`, …) from
 * free-text queries so a query cannot widen the search beyond the vault
 * repository (GitHub ORs multiple `repo:` qualifiers).
 */
/**
 * B-02 (2026-11 audit): a folder that can be put in a code-search `path:`
 * qualifier as is — no whitespace, quote, colon, backslash or parenthesis
 * (any of them could close the qualifier and add another one, such as
 * `repo:`). Other folders are searched by the tree scan, which filters
 * paths locally.
 */
export function isQualifierSafeFolder(folder: string): boolean {
  return !/[\s"':\\()]/.test(folder);
}

export function sanitizeSearchQuery(query: string): string {
  return query
    .replace(
      /(^|\s)-?(repo|org|user|owner|path|in|is|fork|language|extension|filename|size):\S*/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Security review (lot B): the Contents API answers a folder with its
 * listing (an array), a symbolic link or a submodule with their own type,
 * and a link to a file with THAT file (another path). Only a regular file
 * at the path asked is a note: anything else is refused, never read or
 * written as one.
 */
function assertNoteResponse(t: GithubTarget, path: string, data: unknown): GitHubContentResponse {
  if (Array.isArray(data)) throw new VaultPathKindError(path, "folder");
  const d = data as GitHubContentResponse;
  if (d?.type === "dir") throw new VaultPathKindError(path, "folder");
  // `type` is always sent by GitHub; a stub without one is taken as a file.
  if ((d?.type !== undefined && d.type !== "file") || d?.path !== toRepoPath(t, path)) {
    throw new VaultPathKindError(path, "not_a_note");
  }
  return d;
}

// --- Read ---

export async function vaultRead(path: string): Promise<VaultFile> {
  validateVaultPath(path);
  const t = getConfig();
  const { pat, repo } = t;
  const res = await fetchWithTimeout(
    `${GITHUB_API}/repos/${repo}/contents/${encodeURIPath(toRepoPath(t, path))}`,
    { headers: headers(pat) },
    FETCH_TIMEOUT
  );

  if (!res.ok) {
    if (res.status === 404) throw new VaultNotFoundError(path);
    if (res.status === 401 || res.status === 403)
      throw new VaultAuthError(`GitHub API ${res.status} for ${path}`);
    throw new Error(`GitHub API error: ${res.status}`);
  }

  const data = assertNoteResponse(t, path, await res.json());
  const repoPath = fromRepoPath(t, data.path) ?? path;
  // FIX-02: over 1 MB the Contents API answers without the content
  // (`encoding: "none"`); read the bytes with the raw media type, up to
  // MAX_NOTE_READ_BYTES. A binary file is refused instead of being decoded.
  assertReadableSize(repoPath, data.size ?? 0);
  const withoutContent = data.encoding === "none" || (!data.content && (data.size ?? 0) > 0);
  const bytes = withoutContent ? await readRaw(t, path) : Buffer.from(data.content ?? "", "base64");
  const content = decodeNoteBytes(repoPath, bytes);

  return {
    path: repoPath,
    name: data.name,
    sha: data.sha,
    content,
    size: data.size,
  };
}

/** FIX-02: a file's bytes through the raw media type (files over 1 MB). */
async function readRaw(t: GithubTarget, path: string): Promise<Uint8Array> {
  const res = await fetchWithTimeout(
    `${GITHUB_API}/repos/${t.repo}/contents/${encodeURIPath(toRepoPath(t, path))}`,
    { headers: { ...headers(t.pat), Accept: "application/vnd.github.raw" } },
    RAW_FETCH_TIMEOUT
  );
  if (!res.ok) {
    if (res.status === 404) throw new VaultNotFoundError(path);
    if (res.status === 401 || res.status === 403)
      throw new VaultAuthError(`GitHub API ${res.status} for ${path}`);
    throw new Error(`GitHub API error: ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * MSR-01: read a file by its git blob SHA (the search index reads the notes
 * listed by the tree). Returns the rate-limit headers so a batch can stop
 * before exhausting the token's quota.
 */
export async function vaultReadBlob(sha: string): Promise<{
  content: string;
  rateRemaining: number | null;
  rateReset: number | null;
}> {
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error("Invalid blob SHA");
  const { pat, repo } = getConfig();
  const res = await fetchWithTimeout(
    `${GITHUB_API}/repos/${repo}/git/blobs/${sha}`,
    { headers: headers(pat) },
    FETCH_TIMEOUT
  );
  const remaining = res.headers.get("x-ratelimit-remaining");
  const reset = res.headers.get("x-ratelimit-reset");
  const rateRemaining = remaining === null ? null : Number(remaining);
  const rateReset = reset === null ? null : Number(reset) * 1000;
  if (!res.ok) {
    if (res.status === 404) throw new VaultNotFoundError(sha);
    if (res.status === 401 || res.status === 403) {
      throw new VaultAuthError(`GitHub API ${res.status} for blob ${sha}`);
    }
    throw new Error(`GitHub API error: ${res.status}`);
  }
  const data = (await res.json()) as { content?: string; encoding?: string };
  const raw = data.content ?? "";
  const content =
    data.encoding === "base64"
      ? Buffer.from(raw.replace(/\n/g, ""), "base64").toString("utf-8")
      : raw;
  return { content, rateRemaining, rateReset };
}

// --- Write (create or update) ---

/**
 * FIX-01 (vault spec, lot 0): GitHub's answer when the version given with a
 * write or a delete is not the file's current one — 409 (the `sha` is
 * stale), or 422 about the `sha` (the file was created or changed between
 * the read and the write: "\"sha\" wasn't supplied"). Other 422s (an invalid
 * path, a body GitHub refuses) stay ordinary errors.
 */
export function isShaConflict(status: number, body: string): boolean {
  if (status === 409) return true;
  return status === 422 && /\bsha\b/i.test(body);
}

/** WRT-02: waits before retrying a write that lost a branch race (+ jitter). */
const BRANCH_RACE_BACKOFF_MS = [200, 400, 800] as const;
let raceSleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));

/** Test hook: replace the wait between WRT-02 retries. */
export function __setBranchRaceSleepForTests(fn: ((ms: number) => Promise<void>) | null): void {
  raceSleep = fn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
}

function raceDelay(attempt: number): number {
  const base = BRANCH_RACE_BACKOFF_MS[attempt] ?? 800;
  return base + Math.floor(Math.random() * base);
}

/** The blob SHA of the file at `url` now, or null when there is none. */
async function currentFileSha(url: string, pat: string, path: string): Promise<string | null> {
  const res = await fetchWithTimeout(url, { headers: headers(pat) }, FETCH_TIMEOUT);
  if (res.status === 404) return null;
  if (!res.ok) {
    if (res.status === 401 || res.status === 403)
      throw new VaultAuthError(`GitHub API ${res.status} for ${path}`);
    throw new Error(`GitHub API error: ${res.status}`);
  }
  return ((await res.json()) as GitHubContentResponse).sha;
}

/**
 * WRT-02: send a PUT or DELETE of the Contents API. A version conflict
 * (FIX-01) is either a conflict on the NOTE (its version moved: refused
 * with `VaultConflictError`) or a race on the BRANCH (the head moved for
 * another file between GitHub's read and its ref update): the note's
 * version is read again and, when it has not moved, the same request is
 * sent again — 3 more times at most, after 200, 400, 800 ms plus jitter.
 */
async function sendWithBranchRetry(
  url: string,
  pat: string,
  path: string,
  method: "PUT" | "DELETE",
  body: Record<string, unknown>,
  /** The version the request expects (null: the file must not exist). */
  expected: string | null
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchWithTimeout(
      url,
      { method, headers: headers(pat), body: JSON.stringify(body) },
      FETCH_TIMEOUT
    );
    if (res.ok) return res;
    const err = await res.text();
    if (!isShaConflict(res.status, err)) {
      throw new Error(`GitHub ${method} error: ${res.status} — ${err}`);
    }
    if (attempt >= BRANCH_RACE_BACKOFF_MS.length) throw new VaultConflictError(path);
    // A conflict on the note itself is final; a branch race is retried.
    if ((await currentFileSha(url, pat, path)) !== expected) throw new VaultConflictError(path);
    await raceSleep(raceDelay(attempt));
  }
}

export interface GithubWriteOptions {
  /** WRT-04: the commit author (the committer stays the token owner). */
  author?: { name: string; email: string } | undefined;
  /** WRT-03: create only — refused (`VaultConflictError`) when the file exists. */
  createOnly?: boolean | undefined;
}

export async function vaultWrite(
  path: string,
  content: string,
  message?: string,
  knownSha?: string,
  opts: GithubWriteOptions = {}
): Promise<{ path: string; sha: string; created: boolean }> {
  validateVaultWritePath(path);
  const t = getConfig();
  const { pat, repo } = t;
  const url = `${GITHUB_API}/repos/${repo}/contents/${encodeURIPath(toRepoPath(t, path))}`;

  // Use known SHA if provided, otherwise fetch (never for a create-only write).
  let existingSha = opts.createOnly ? undefined : knownSha;
  if (!existingSha && !opts.createOnly) {
    const getRes = await fetchWithTimeout(url, { headers: headers(pat) }, FETCH_TIMEOUT);
    if (getRes.ok) {
      const existing = assertNoteResponse(t, path, await getRes.json());
      existingSha = existing.sha;
    } else if (getRes.status !== 404) {
      throw new Error(`GitHub API error: ${getRes.status}`);
    }
  }

  const body: Record<string, unknown> = {
    message: message || "Update via Doggybrain",
    content: Buffer.from(content, "utf-8").toString("base64"),
  };
  if (existingSha) {
    body.sha = existingSha;
  }
  if (opts.author) body.author = opts.author;

  const putRes = await sendWithBranchRetry(url, pat, path, "PUT", body, existingSha ?? null);

  const result = await putRes.json();
  return {
    path: fromRepoPath(t, result.content.path) ?? path,
    sha: result.content.sha,
    created: !existingSha,
  };
}

// --- Delete ---

export async function vaultDelete(
  path: string,
  message?: string,
  knownSha?: string,
  opts: GithubWriteOptions = {}
): Promise<{ path: string }> {
  validateVaultWritePath(path);
  const t = getConfig();
  const { pat, repo } = t;
  const url = `${GITHUB_API}/repos/${repo}/contents/${encodeURIPath(toRepoPath(t, path))}`;

  // Use known SHA if provided, otherwise fetch
  let sha = knownSha;
  if (!sha) {
    const getRes = await fetchWithTimeout(url, { headers: headers(pat) }, FETCH_TIMEOUT);
    if (!getRes.ok) {
      if (getRes.status === 404) throw new VaultNotFoundError(path);
      if (getRes.status === 401 || getRes.status === 403)
        throw new VaultAuthError(`GitHub API ${getRes.status} for ${path}`);
      throw new Error(`GitHub API error: ${getRes.status}`);
    }
    const existing = assertNoteResponse(t, path, await getRes.json());
    sha = existing.sha;
  }

  await sendWithBranchRetry(
    url,
    pat,
    path,
    "DELETE",
    {
      message: message || `Delete ${path} via Doggybrain`,
      sha,
      ...(opts.author ? { author: opts.author } : {}),
    },
    sha
  );

  return { path };
}

// --- List directory ---

export async function vaultList(folder?: string): Promise<VaultListEntry[]> {
  if (folder) validateVaultPath(folder);
  const t = getConfig();
  const { pat, repo } = t;
  const repoFolder = toRepoPath(t, (folder ?? "").replace(/\/+$/, ""));
  const pathSegment = repoFolder ? `/${encodeURIPath(repoFolder)}` : "";
  const res = await fetchWithTimeout(
    `${GITHUB_API}/repos/${repo}/contents${pathSegment}`,
    { headers: headers(pat) },
    FETCH_TIMEOUT
  );

  if (!res.ok) {
    if (res.status === 404) throw new VaultNotFoundError(folder || "/");
    if (res.status === 401 || res.status === 403)
      throw new VaultAuthError(`GitHub API ${res.status} for ${folder || "/"}`);
    throw new Error(`GitHub API error: ${res.status}`);
  }

  const data = (await res.json()) as GitHubDirectoryEntry[];
  if (!Array.isArray(data)) {
    throw new Error(`Path is a file, not a directory: ${folder}`);
  }

  return data.map((item) => ({
    name: item.name,
    path: fromRepoPath(t, item.path) ?? item.path,
    type: item.type === "dir" ? ("dir" as const) : ("file" as const),
    size: item.size || 0,
  }));
}

// --- Search ---

interface GitTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree";
  sha: string;
  size?: number;
}

interface GitTreeResponse {
  sha: string;
  tree: GitTreeEntry[];
  truncated: boolean;
}

export async function vaultSearch(
  query: string,
  folder?: string,
  limit = 10,
  page = 1
): Promise<{ results: SearchResult[]; totalCount: number; method: "github_search" | "tree_grep" }> {
  if (folder) validateVaultPath(folder);

  // Try GitHub Code Search first — B-02: only with a folder that cannot
  // smuggle another qualifier into the query.
  if (!folder || isQualifierSafeFolder(folder)) {
    const codeSearchResult = await tryCodeSearch(query, folder, limit, page);
    if (codeSearchResult.totalCount > 0) {
      return { ...codeSearchResult, method: "github_search" };
    }
  }

  // Fallback: Git Trees + content grep (for small/unindexed repos)
  return { ...(await treeGrep(query, folder, limit, page)), method: "tree_grep" };
}

async function tryCodeSearch(
  query: string,
  folder: string | undefined,
  limit: number,
  page: number
): Promise<{ results: SearchResult[]; totalCount: number }> {
  const t = getConfig();
  const { pat, repo } = t;

  const cleanQuery = sanitizeSearchQuery(query);
  if (!cleanQuery) throw new Error("Search query is empty after removing GitHub qualifiers");
  let q = `${cleanQuery} repo:${repo}`;
  const scope = toRepoPath(t, (folder ?? "").replace(/\/+$/, ""));
  if (scope) q += ` path:${scope}`;

  const res = await fetchWithTimeout(
    `${GITHUB_API}/search/code?q=${encodeURIComponent(q)}&per_page=${limit}&page=${page}`,
    {
      headers: {
        ...headers(pat),
        Accept: "application/vnd.github.text-match+json",
      },
    },
    FETCH_TIMEOUT
  );

  if (!res.ok) return { results: [], totalCount: 0 };

  const data = (await res.json()) as GitHubSearchResponse;
  const results: SearchResult[] = [];
  let foreign = 0;
  for (const item of data.items || []) {
    // B-02: only results of the configured repository, whatever the query
    // ended up asking (a result without its repository is not trusted).
    if (item.repository?.full_name?.toLowerCase() !== repo.toLowerCase()) {
      foreign++;
      continue;
    }
    const path = fromRepoPath(t, item.path);
    if (path === null) continue;
    results.push({
      name: item.name,
      path,
      textMatches: (item.text_matches || []).map((m) => m.fragment),
    });
  }
  return {
    totalCount: t.root || foreign > 0 ? results.length : data.total_count,
    results,
  };
}

async function treeGrep(
  query: string,
  folder: string | undefined,
  limit: number,
  page: number
): Promise<{ results: SearchResult[]; totalCount: number }> {
  const target = getConfig();
  const { pat, repo } = target;

  // Get full file tree
  const treeRes = await fetchWithTimeout(
    `${GITHUB_API}/repos/${repo}/git/trees/${target.branch}?recursive=1`,
    { headers: headers(pat) },
    FETCH_TIMEOUT
  );

  if (!treeRes.ok) throw new Error(`GitHub Trees error: ${treeRes.status}`);

  const tree = (await treeRes.json()) as GitTreeResponse;

  // Filter to markdown files in target folder (vault paths: under the root folder)
  let mdFiles: GitTreeEntry[] = [];
  for (const t of tree.tree) {
    if (t.type !== "blob" || !t.path.endsWith(".md")) continue;
    const path = fromRepoPath(target, t.path);
    if (path !== null) mdFiles.push({ ...t, path });
  }
  if (folder) {
    const prefix = folder.replace(/\/$/, "");
    mdFiles = mdFiles.filter((t) => t.path.startsWith(prefix + "/") || t.path === prefix);
  }

  // B3 (2026-11 audit): ranked like the KV backend — stopwords dropped,
  // accent-insensitive, light stemming; a file needs one matching term, and
  // files matching more terms (in the name: double) come first.
  const terms = queryTerms(query);
  if (terms.length === 0) return { totalCount: 0, results: [] };

  interface Hit {
    result: SearchResult;
    score: number;
  }
  const hits: Hit[] = [];
  const contentCandidates: Array<{ file: GitTreeEntry; name: Searchable; nameScore: number }> = [];

  // First pass: file names. A name holding every term needs no content read.
  for (const file of mdFiles) {
    const name = searchable(file.path.replace(/\.md$/, ""));
    const s = scoreNote(terms, name, null);
    if (s.matched.length === terms.length) {
      hits.push({
        score: s.score,
        result: {
          name: file.path.split("/").pop() || file.path,
          path: file.path,
          textMatches: [`Filename match`],
        },
      });
    } else {
      contentCandidates.push({ file, name, nameScore: s.score });
    }
  }

  // Second pass: read content of remaining files to search inside
  // Limit concurrent reads to avoid rate limiting
  const MAX_CONTENT_READS = 20;
  const toRead = contentCandidates.slice(0, MAX_CONTENT_READS);

  const readResults = await Promise.all(
    toRead.map(async ({ file, name, nameScore }): Promise<Hit | null> => {
      const fileName = file.path.split("/").pop() || file.path;
      const nameOnly = (): Hit | null =>
        nameScore > 0
          ? {
              score: nameScore,
              result: { name: fileName, path: file.path, textMatches: [`Filename match`] },
            }
          : null;
      try {
        const res = await fetchWithTimeout(
          `${GITHUB_API}/repos/${repo}/contents/${encodeURIPath(toRepoPath(target, file.path))}`,
          { headers: headers(pat) },
          FETCH_TIMEOUT
        );
        if (!res.ok) return nameOnly();

        // A link or anything but a note: the name only, never the file it points to.
        const data = assertNoteResponse(target, file.path, await res.json());
        const content = Buffer.from(data.content, "base64").toString("utf-8");
        const body = searchable(content);
        const s = scoreNote(terms, name, body);
        if (s.score === 0) return null;
        const inContent = s.matched.filter((q) => termMatches(body, q));
        return {
          score: s.score,
          result: {
            name: fileName,
            path: file.path,
            textMatches: [inContent.length ? bestSnippet(content, inContent) : `Filename match`],
            provenance: noteProvenance(content),
          },
        };
      } catch {
        return nameOnly();
      }
    })
  );
  for (const r of readResults) if (r) hits.push(r);
  // Files not read (beyond the cap) still count through their name.
  for (const c of contentCandidates.slice(MAX_CONTENT_READS)) {
    if (c.nameScore > 0) {
      hits.push({
        score: c.nameScore,
        result: {
          name: c.file.path.split("/").pop() || c.file.path,
          path: c.file.path,
          textMatches: [`Filename match`],
        },
      });
    }
  }

  // Stable sort: equal scores keep the tree order.
  hits.sort((a, b) => b.score - a.score);
  const allResults = hits.map((h) => h.result);
  const offset = (page - 1) * limit;

  return {
    totalCount: allResults.length,
    results: allResults.slice(offset, offset + limit),
  };
}

// --- Recent commits (files modified recently) ---

/** FIX-06: at most this many commits are walked per call… */
export const RECENT_MAX_COMMITS = 300;
/** …and for at most this long (the notes found so far are returned). */
export const RECENT_TIME_BUDGET_MS = 8_000;
/** FIX-06: commit details are immutable — cached per SHA (derived data, never exported). */
export const COMMIT_CACHE_PREFIX = "vcommit:";
const COMMIT_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
const COMMITS_PER_PAGE = 100;
const DETAIL_CONCURRENCY = 8;

interface CommitListItem {
  sha: string;
  commit: { message: string; author: { name: string; date: string } };
}

function commitCache(): KVStore | null {
  try {
    return getContextKVStore();
  } catch {
    // silent-swallow-ok: no KV in this context — details are fetched every time.
    return null;
  }
}

/** The files a commit touched (cache first), or null when GitHub did not say. */
async function commitFiles(
  t: GithubTarget,
  sha: string,
  kv: KVStore | null
): Promise<string[] | null> {
  const key = `${COMMIT_CACHE_PREFIX}${sha}`;
  if (kv) {
    const cached = await kv.get(key).catch(() => null);
    if (cached) {
      try {
        const v = JSON.parse(cached) as { files?: unknown };
        if (Array.isArray(v.files) && v.files.every((f) => typeof f === "string")) {
          return v.files as string[];
        }
      } catch {
        // silent-swallow-ok: an unreadable cache entry is refetched below.
      }
    }
  }
  const res = await fetchWithTimeout(
    `${GITHUB_API}/repos/${t.repo}/commits/${sha}`,
    { headers: headers(t.pat) },
    FETCH_TIMEOUT
  );
  if (!res.ok) return null;
  const detail = (await res.json()) as { files?: Array<{ filename?: unknown }> };
  const files = (detail.files ?? [])
    .map((f) => f.filename)
    .filter((f): f is string => typeof f === "string");
  if (kv) {
    await kv.set(key, JSON.stringify({ files }), COMMIT_CACHE_TTL_SECONDS).catch(() => undefined);
  }
  return files;
}

export async function vaultRecentCommits(
  limit: number,
  folder?: string,
  since?: string
): Promise<RecentNote[]> {
  if (folder) validateVaultPath(folder);
  const t = getConfig();
  const { pat, repo } = t;

  // Use commits API with path filter — returns commits that touch files in folder
  let base = `${GITHUB_API}/repos/${repo}/commits?per_page=${COMMITS_PER_PAGE}`;
  const scope = toRepoPath(t, (folder ?? "").replace(/\/$/, ""));
  if (scope) {
    base += `&path=${encodeURIComponent(scope)}`;
  }
  if (since) {
    // Ensure ISO format for GitHub API
    const sinceDate = since.includes("T") ? since : `${since}T00:00:00Z`;
    base += `&since=${encodeURIComponent(sinceDate)}`;
  }

  // FIX-06: walk up to RECENT_MAX_COMMITS commits (pages of 100) or
  // RECENT_TIME_BUDGET_MS, so notes changed before a run of commits on the
  // same file are still found; each commit's file list comes from the cache.
  const deadline = Date.now() + RECENT_TIME_BUDGET_MS;
  const kv = commitCache();
  // Deduplicate by file path — we want unique recently modified files
  const seen = new Set<string>();
  const results: RecentNote[] = [];
  let walked = 0;

  for (let page = 1; walked < RECENT_MAX_COMMITS && results.length < limit; page++) {
    const url = page === 1 ? base : `${base}&page=${page}`;
    const res = await fetchWithTimeout(url, { headers: headers(pat) }, 15_000);
    if (!res.ok) {
      if (page === 1) throw new Error(`GitHub Commits error: ${res.status}`);
      break;
    }
    const commits = ((await res.json()) as CommitListItem[]).slice(0, RECENT_MAX_COMMITS - walked);
    walked += commits.length;

    for (let i = 0; i < commits.length && results.length < limit; i += DETAIL_CONCURRENCY) {
      if (Date.now() > deadline) return results;
      const chunk = commits.slice(i, i + DETAIL_CONCURRENCY);
      const files = await Promise.all(chunk.map((c) => commitFiles(t, c.sha, kv)));
      chunk.forEach((commit, j) => {
        for (const file of files[j] ?? []) {
          if (results.length >= limit) break;
          const filename = fromRepoPath(t, file);
          if (filename === null) continue;
          if (!filename.endsWith(".md")) continue;
          if (folder && !filename.startsWith(folder.replace(/\/$/, "") + "/")) continue;
          if (seen.has(filename)) continue;

          seen.add(filename);
          results.push({
            path: filename,
            message: commit.commit.message.split("\n")[0] ?? "",
            date: commit.commit.author.date,
            author: commit.commit.author.name,
          });
        }
      });
    }
    if (commits.length < COMMITS_PER_PAGE || Date.now() > deadline) break;
  }

  return results;
}

// --- Last change of one note (MST-03: which copy is newer) ---

/** Date of the last commit that touched `path`, or null when unknown. */
export async function vaultLastModified(path: string): Promise<string | null> {
  validateVaultPath(path);
  const t = getConfig();
  const res = await fetchWithTimeout(
    `${GITHUB_API}/repos/${t.repo}/commits?per_page=1&sha=${encodeURIComponent(t.branch)}` +
      `&path=${encodeURIComponent(toRepoPath(t, path))}`,
    { headers: headers(t.pat) },
    FETCH_TIMEOUT
  );
  if (!res.ok) return null;
  const commits = (await res.json()) as Array<{
    commit?: { committer?: { date?: string }; author?: { date?: string } };
  }>;
  const c = commits[0]?.commit;
  return c?.committer?.date ?? c?.author?.date ?? null;
}

// --- Tree listing (for stats) ---

export async function vaultTree(folder?: string): Promise<TreeFile[]> {
  if (folder) validateVaultPath(folder);
  const target = getConfig();
  const { pat, repo } = target;

  const res = await fetchWithTimeout(
    `${GITHUB_API}/repos/${repo}/git/trees/${target.branch}?recursive=1`,
    { headers: headers(pat) },
    FETCH_TIMEOUT
  );

  if (!res.ok) throw new Error(`GitHub Trees error: ${res.status}`);

  const tree = (await res.json()) as GitTreeResponse;

  let files: TreeFile[] = [];
  for (const t of tree.tree) {
    if (t.type !== "blob") continue;
    const path = fromRepoPath(target, t.path);
    if (path !== null) files.push({ path, size: t.size || 0, sha: t.sha });
  }

  if (folder) {
    const prefix = folder.replace(/\/$/, "") + "/";
    files = files.filter((f) => f.path.startsWith(prefix));
  }

  return files;
}

// --- Health check ---

export async function checkVaultHealth(): Promise<{
  ok: boolean;
  patValid: boolean;
  repoAccessible: boolean;
  rateLimit: { remaining: number; limit: number; reset: string };
  /** Vault spec WRT-06: the repository's visibility (null when GitHub did not say). */
  private?: boolean | null;
  error?: string;
}> {
  const { pat, repo } = getConfig();

  const res = await fetchWithTimeout(
    `${GITHUB_API}/repos/${repo}`,
    { headers: headers(pat) },
    FETCH_TIMEOUT
  );

  const rateLimitRemaining = parseInt(res.headers.get("x-ratelimit-remaining") || "0");
  const rateLimitTotal = parseInt(res.headers.get("x-ratelimit-limit") || "0");
  const rateLimitReset = new Date(
    parseInt(res.headers.get("x-ratelimit-reset") || "0") * 1000
  ).toISOString();

  const rateLimit = { remaining: rateLimitRemaining, limit: rateLimitTotal, reset: rateLimitReset };

  if (!res.ok) {
    return {
      ok: false,
      patValid: res.status !== 401,
      repoAccessible: false,
      rateLimit,
      error: `${res.status}`,
    };
  }

  const data = (await res.json().catch(() => null)) as _GitHubRepoResponse | null;
  const isPrivate = typeof data?.private === "boolean" ? data.private : null;
  return { ok: true, patValid: true, repoAccessible: true, rateLimit, private: isPrivate };
}

// --- Helpers ---

function encodeURIPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}
