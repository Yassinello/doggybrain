/**
 * Vault spec, lot 0 (docs/specs/vault-cdc.md §2) — regression tests:
 *
 * - FIX-01: a stale version on GitHub is the same `VaultConflictError` as on
 *   KV and Drive (one contract for the three storages).
 * - FIX-02: notes over 1 MB are read whole on GitHub (raw media type); a
 *   binary or too large file is an explicit error, never an empty or
 *   corrupted text (GitHub and Drive).
 * - FIX-06: `vault_recent` on GitHub walks past the last 100 commits (at
 *   most 300) and caches each commit's files in KV.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { KVStore } from "@/core/kv-store";
import { VaultConflictError, VaultUnreadableFileError } from "@/core/connector-errors";
import { makeMemoryKV } from "./memory-kv";
import { FakeGitHub } from "../../../../../tests/helpers/fake-github";
import { FakeGoogleDrive } from "../../../../../tests/helpers/fake-google-drive";

const cache = { kv: null as (KVStore & { store: Map<string, string> }) | null };
vi.mock("@/core/request-context", async (orig) => ({
  ...(await orig<typeof import("@/core/request-context")>()),
  getContextKVStore: () => {
    if (!cache.kv) throw new Error("no KV in this test");
    return cache.kv;
  },
}));

import type { VaultBackend } from "../backend";
import { createKvVaultBackend } from "../kv-backend";
import { createGithubVaultBackend } from "../github-backend";
import { createDriveVaultBackend } from "../drive-backend";
import { COMMIT_CACHE_PREFIX, RECENT_MAX_COMMITS, isShaConflict } from "../github";
import { MAX_NOTE_READ_BYTES } from "../file-kind";

const REPO = "me/notes";
const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(2048, 7)]);

let gh: FakeGitHub;
let drive: FakeGoogleDrive;
let driveFolder: string;

function github(): VaultBackend {
  return createGithubVaultBackend(() => ({ pat: "t", repo: REPO, branch: "main", root: "" }));
}

function driveBackend(): VaultBackend {
  return createDriveVaultBackend({
    config: () => ({ account: "me", folderId: driveFolder }),
    token: async () => "token",
    fetch: drive.fetch as typeof fetch,
    sleep: async () => undefined,
    treeTtlMs: 0,
  });
}

beforeEach(() => {
  gh = new FakeGitHub();
  gh.addRepo(REPO);
  gh.edit(REPO, { "README.md": "hello" }, "init");
  vi.stubGlobal("fetch", gh.fetch);
  drive = new FakeGoogleDrive();
  driveFolder = drive.addFolder("Brain");
  cache.kv = makeMemoryKV();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── FIX-01 ───────────────────────────────────────────────────────────

describe("FIX-01 — one conflict contract for the three storages", () => {
  const stores: Record<string, () => VaultBackend> = {
    kv: () => {
      const kv = makeMemoryKV();
      return createKvVaultBackend(() => kv);
    },
    github,
    drive: driveBackend,
  };

  for (const [kind, make] of Object.entries(stores)) {
    it(`${kind}: a stale version on write or delete is a VaultConflictError`, async () => {
      const vault = make();
      const first = await vault.write("Notes/n.md", "v1");
      await vault.write("Notes/n.md", "v2", { expectedVersion: first.sha });

      const write = await vault
        .write("Notes/n.md", "v3", { expectedVersion: first.sha })
        .catch((e: unknown) => e);
      expect(write).toBeInstanceOf(VaultConflictError);
      expect((write as VaultConflictError).recovery).toBe(
        new VaultConflictError("Notes/n.md").recovery
      );
      expect((write as VaultConflictError).message).toBe(
        "Note changed since it was read: Notes/n.md"
      );

      const del = await vault
        .delete("Notes/n.md", { expectedVersion: first.sha })
        .catch((e: unknown) => e);
      expect(del).toBeInstanceOf(VaultConflictError);
      expect((await vault.read("Notes/n.md")).content).toBe("v2");
    });
  }

  it("github: a note created between the read and the write (422 about the sha) is a conflict", async () => {
    const vault = github();
    // The note appears right after the write looked it up (Obsidian pushes).
    gh.onRequest = (call) => {
      if (call.method === "PUT" && call.path.endsWith("/race.md")) {
        gh.onRequest = null;
        gh.edit(REPO, { "race.md": "from Obsidian" });
      }
    };
    await expect(vault.write("race.md", "from Claude")).rejects.toBeInstanceOf(VaultConflictError);
    expect((await vault.read("race.md")).content).toBe("from Obsidian");
  });

  it("isShaConflict: 409 always, 422 only when GitHub talks about the sha", () => {
    expect(isShaConflict(409, "conflict")).toBe(true);
    expect(
      isShaConflict(422, '{"message":"Invalid request.\\n\\n\\"sha\\" wasn\'t supplied."}')
    ).toBe(true);
    expect(isShaConflict(422, '{"message":"path contains a malformed path component"}')).toBe(
      false
    );
    expect(isShaConflict(500, "sha")).toBe(false);
  });
});

// ── FIX-02 ───────────────────────────────────────────────────────────

describe("FIX-02 — large and binary files", () => {
  it("github: a note of 1.5 MB is read whole through the raw media type", async () => {
    const big = `# Big\n${"lorem ipsum é ".repeat(110_000)}`;
    expect(Buffer.byteLength(big)).toBeGreaterThan(1.5 * 1024 * 1024);
    gh.edit(REPO, { "Notes/big.md": big });
    const r = await github().read("Notes/big.md");
    expect(r.content).toBe(big);
    expect(r.content.length).toBeGreaterThan(0);
    const raw = gh.calls.filter((c) => c.path.endsWith("/contents/Notes/big.md"));
    expect(raw).toHaveLength(2); // metadata (no content), then the raw bytes
  });

  it("github: a PDF is refused with its type and size, never decoded", async () => {
    const head = gh.getRef(REPO, "heads/main")!;
    const files = { ...gh.files(REPO, head), "Sources/paper.pdf": PDF } as Record<
      string,
      string | Buffer
    >;
    gh.setRef(REPO, "heads/main", gh.commit(REPO, files, "add pdf", head));

    const err = await github()
      .read("Sources/paper.pdf")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultUnreadableFileError);
    expect((err as Error).message).toBe(
      'Not a text note: "Sources/paper.pdf" is a PDF file (2 KB).'
    );
  });

  it("github: a file over 10 MB is refused without downloading it", async () => {
    gh.contentsInlineCap = 10; // keep the fake small: report a large size
    const head = gh.getRef(REPO, "heads/main")!;
    const huge = Buffer.alloc(MAX_NOTE_READ_BYTES + 1, 0x61);
    gh.setRef(
      REPO,
      "heads/main",
      gh.commit(REPO, { ...gh.files(REPO, head), "huge.md": huge }, "huge", head)
    );
    gh.calls = [];
    const err = await github()
      .read("huge.md")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultUnreadableFileError);
    expect((err as Error).message).toMatch(
      /^Too large to read as a note: "huge\.md" \(file, 10\.0 MB/
    );
    expect(gh.calls).toHaveLength(1); // no raw download
  });

  it("github: an empty note is still an empty text; a text with a NUL byte is binary", async () => {
    gh.edit(REPO, { "empty.md": "", "nul.md": "abc\u0000def" });
    expect((await github().read("empty.md")).content).toBe("");
    await expect(github().read("nul.md")).rejects.toBeInstanceOf(VaultUnreadableFileError);
  });

  it("drive: a PDF (by its type) and a binary (by its bytes) are refused; a Markdown file reads", async () => {
    drive.addFile("paper.pdf", PDF, driveFolder, "application/pdf");
    drive.addFile(
      "blob.md",
      Buffer.from([0x23, 0x20, 0x00, 0x01]),
      driveFolder,
      "application/octet-stream"
    );
    drive.addFile("note.md", "# Note\nété", driveFolder, "application/octet-stream");
    const vault = driveBackend();

    const pdf = await vault.read("paper.pdf").catch((e: unknown) => e);
    expect(pdf).toBeInstanceOf(VaultUnreadableFileError);
    expect((pdf as Error).message).toBe('Not a text note: "paper.pdf" is a PDF file (2 KB).');
    const blob = await vault.read("blob.md").catch((e: unknown) => e);
    expect((blob as Error).message).toBe('Not a text note: "blob.md" is a binary file (4 bytes).');
    expect((await vault.read("note.md")).content).toBe("# Note\nété");
  });
});

// ── FIX-06 ───────────────────────────────────────────────────────────

describe("FIX-06 — vault_recent past the last 100 commits", () => {
  /** `notes` distinct notes, then `noise` commits on a state file (newest). */
  function history(notes: number, noise: number): void {
    for (let i = 0; i < notes; i++) gh.edit(REPO, { [`Notes/n${i}.md`]: `note ${i}` }, `n${i}`);
    for (let i = 0; i < noise; i++) gh.edit(REPO, { "System/state.json": `{"i":${i}}` }, "state");
  }

  const detailCalls = () => gh.calls.filter((c) => /\/commits\/\w+$/.test(c.path.split("?")[0]!));

  it("finds 20 notes behind 150 commits on one file, then answers from the cache", async () => {
    history(25, 150);
    const vault = github();
    const recent = await vault.recent(20);
    expect(recent).toHaveLength(20);
    expect(recent[0]!.path).toBe("Notes/n24.md");
    expect(recent[19]!.path).toBe("Notes/n5.md");
    expect(recent[0]).toMatchObject({ message: "n24", author: "Owner" });
    const firstDetails = detailCalls().length;
    expect(firstDetails).toBeGreaterThan(100);
    expect([...cache.kv!.store.keys()].every((k) => k.startsWith(COMMIT_CACHE_PREFIX))).toBe(true);

    gh.calls = [];
    expect(await vault.recent(20)).toEqual(recent);
    expect(detailCalls()).toHaveLength(0);
  });

  it(`walks at most ${RECENT_MAX_COMMITS} commits`, async () => {
    history(3, 320);
    const recent = await github().recent(10);
    expect(recent.map((n) => n.path)).toEqual([]);
    expect(detailCalls()).toHaveLength(RECENT_MAX_COMMITS);
  });

  it("still works without a KV (details fetched every time)", async () => {
    cache.kv = null;
    history(2, 3);
    expect((await github().recent(5)).map((n) => n.path)).toEqual([
      "Notes/n1.md",
      "Notes/n0.md",
      "README.md",
    ]);
  });
});

// ── FIX-04 ───────────────────────────────────────────────────────────

describe("FIX-04 — the vault guide", () => {
  it("names Memory → Storage and the current conflict advice, not the old KV default", async () => {
    const { VAULT_GUIDE } = await import("../../guide");
    expect(VAULT_GUIDE).toContain("Memory → Storage");
    expect(VAULT_GUIDE).toMatch(/Google Drive/);
    expect(VAULT_GUIDE).not.toMatch(/KV \(default\)/);
    expect(VAULT_GUIDE).not.toMatch(/409 conflict/);
    expect(VAULT_GUIDE).toMatch(/Note changed since it was read/);
    expect(VAULT_GUIDE).toMatch(/Not a text note/);
  });
});
