/**
 * Vault spec, lot A — "safe writes", on the three storages (KV, a fake
 * GitHub, a fake Google Drive), through the tools as two MCP clients call
 * them:
 *
 *   - WRT-01: the 5 cases of §4.1 for vault_write, vault_delete, vault_move
 *     (destination replaced) and save_article; two clients (read A, write
 *     B, write A ⇒ refused with B's content, then A's retry accepted); a
 *     note never read ⇒ refused then accepted; `overwrite: true`; the
 *     "Protect unread notes" switch off (`overwrote`, the KV previous
 *     version); a single client that never passes sha (Claude Desktop
 *     replayed) is refused once per note it never read, never on a note it
 *     read or wrote.
 *   - WRT-02: two simultaneous writes on two notes of GitHub both succeed
 *     (branch race retried; a note conflict is not).
 *   - WRT-03: 5 concurrent appends ⇒ 5 blocks; two clients creating the
 *     daily note ⇒ one note, two blocks; Drive's create-only keeps the
 *     oldest copy across instances.
 *   - WRT-04/05/06: commit author, committer untouched, trailers, message,
 *     label cleaning; the switch back to the token owner; the public
 *     repository warning; existing instance without setting ⇒ each client.
 *   - WRT-07: vault_recent names the client on KV and Drive too.
 *   - The server memory: tenant KV only, bounded (TTL), per client.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { KVStore } from "@/core/kv-store";
import type { CallerMeta } from "@/core/token-scope";
import { runWithCallerMeta } from "@/core/token-scope";
import { makeMemoryKV } from "./memory-kv";
import { makeMemoryKV as makeSharedKV } from "../../../../../tests/helpers/memory-kv";
import { FakeGitHub } from "../../../../../tests/helpers/fake-github";
import { FakeGoogleDrive } from "../../../../../tests/helpers/fake-google-drive";

const h = vi.hoisted(() => ({
  kv: null as unknown as KVStore,
  backend: null as unknown,
  audit: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/core/request-context", async (orig) => ({
  ...(await orig<typeof import("@/core/request-context")>()),
  getContextKVStore: () => h.kv,
}));
vi.mock("../select", async (orig) => ({
  ...(await orig<typeof import("../select")>()),
  getVaultBackend: () => h.backend,
  resolveVaultBackendKind: () => ({
    kind: (h.backend as { kind: string }).kind,
    reason: "setting",
    githubConfigured: false,
  }),
}));
vi.mock("@/core/audit", async (orig) => ({
  ...(await orig<typeof import("@/core/audit")>()),
  recordAuditEvent: (e: Record<string, unknown>) => {
    h.audit.push(e);
  },
}));

import type { DatedVaultBackend, VaultBackendKind } from "../backend";
import { createKvVaultBackend } from "../kv-backend";
import { createGithubVaultBackend } from "../github-backend";
import { createDriveVaultBackend } from "../drive-backend";
import { __setBranchRaceSleepForTests } from "../github";
import { handleVaultWrite } from "../../tools/vault-write";
import { handleVaultRead } from "../../tools/vault-read";
import { handleVaultDelete } from "../../tools/vault-delete";
import { handleVaultMove } from "../../tools/vault-move";
import { handleVaultAppend } from "../../tools/vault-append";
import { handleVaultBatchRead } from "../../tools/vault-batch-read";
import { handleVaultRecent } from "../../tools/vault-recent";
import { getCallerVaultBackend } from "../scoped";
import {
  cleanClientLabel,
  commitAuthorOf,
  defaultCommitSubject,
  LAST_WRITER_TTL_SECONDS,
  SEEN_KEY_PREFIX,
  SEEN_TTL_SECONDS,
  vaultWriterOf,
} from "../concurrency";
import { VAULT_WRITES_KEY } from "@/core/vault-write-settings";
import { PUBLIC_REPO_WARNING, publicRepoWarning, vaultWritesStatus } from "../write-settings-admin";

const REPO = "me/notes";
const KINDS: VaultBackendKind[] = ["kv", "github", "drive"];

const A = {
  tokenId: "aaaa1111",
  deviceId: "dev_claude01",
  label: "Claude",
  access: "full",
  writeAllowed: true,
  profile: null,
  rules: {},
} as unknown as CallerMeta;
const B = {
  tokenId: "bbbb2222",
  deviceId: "dev_chatgpt2",
  label: "ChatGPT",
  access: "full",
  writeAllowed: true,
  profile: null,
  rules: {},
} as unknown as CallerMeta;

let gh: FakeGitHub;
let drive: FakeGoogleDrive;
let driveFolder: string;
let vaultKv: KVStore;
let raw: DatedVaultBackend;

function makeBackend(kind: VaultBackendKind): DatedVaultBackend {
  if (kind === "kv") return createKvVaultBackend(() => vaultKv);
  if (kind === "github") {
    return createGithubVaultBackend(() => ({ pat: "t", repo: REPO, branch: "main", root: "" }));
  }
  return createDriveVaultBackend({
    config: () => ({ account: "me", folderId: driveFolder }),
    token: async () => "token",
    fetch: drive.fetch as typeof fetch,
    sleep: async () => undefined,
    treeTtlMs: 0,
  });
}

function use(kind: VaultBackendKind): void {
  raw = makeBackend(kind);
  h.backend = raw;
}

/** A change made outside Doggybrain (the owner in Obsidian, GitHub's editor). */
async function seed(path: string, content: string): Promise<void> {
  await raw.write(path, content);
}

async function content(path: string): Promise<string> {
  return (await raw.read(path)).content;
}

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

function out(r: ToolResult): Record<string, unknown> {
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}

function as<T>(meta: CallerMeta, fn: () => Promise<T>): Promise<T> {
  return runWithCallerMeta(meta, fn);
}

beforeEach(() => {
  h.kv = makeMemoryKV() as unknown as KVStore;
  h.audit = [];
  vaultKv = makeMemoryKV() as unknown as KVStore;
  gh = new FakeGitHub();
  gh.addRepo(REPO, { private: true });
  gh.edit(REPO, { "README.md": "repository" }, "init");
  vi.stubGlobal("fetch", gh.fetch);
  drive = new FakeGoogleDrive();
  driveFolder = drive.addFolder("Brain");
  __setBranchRaceSleepForTests(async () => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  __setBranchRaceSleepForTests(null);
});

// ── WRT-01: the matrix ───────────────────────────────────────────────

describe.each(KINDS)("WRT-01 on %s", (kind) => {
  beforeEach(() => use(kind));

  it("case 5: a new note is created", async () => {
    const r = await as(A, () => handleVaultWrite({ path: "Notes/new.md", content: "hello" }));
    expect((r as ToolResult).isError).toBeUndefined();
    expect(out(r)).toMatchObject({ success: true, action: "created" });
    expect(await content("Notes/new.md")).toContain("hello");
  });

  it("case 2: a note never read is refused once with its content, then the same call goes through", async () => {
    await seed("Notes/plan.md", "owner's plan");
    const first = (await as(A, () =>
      handleVaultWrite({ path: "Notes/plan.md", content: "blind rewrite" })
    )) as ToolResult;
    expect(first.isError).toBe(true);
    const body = out(first);
    expect(body).toMatchObject({
      success: false,
      error: "conflict",
      reason: "unread",
      path: "Notes/plan.md",
      content: "owner's plan",
      counted_as_read: true,
    });
    expect(body.current_sha).toBe((await raw.read("Notes/plan.md")).sha);
    expect(await content("Notes/plan.md")).toBe("owner's plan");

    const again = await as(A, () =>
      handleVaultWrite({ path: "Notes/plan.md", content: "merged rewrite" })
    );
    expect((again as ToolResult).isError).toBeUndefined();
    expect(await content("Notes/plan.md")).toContain("merged rewrite");
  });

  it("case 3: a note read (or written) by the client at its version is rewritten without sha", async () => {
    await seed("Notes/plan.md", "v1");
    await as(A, () => handleVaultRead({ path: "Notes/plan.md" }));
    const r = await as(A, () => handleVaultWrite({ path: "Notes/plan.md", content: "v2" }));
    expect(out(r)).toMatchObject({ success: true, action: "updated" });
    // Written by A last: A writes again without reading.
    const r2 = await as(A, () => handleVaultWrite({ path: "Notes/plan.md", content: "v3" }));
    expect(out(r2)).toMatchObject({ success: true });
    expect(await content("Notes/plan.md")).toContain("v3");
  });

  it("case 1: a stale sha is refused with the current content", async () => {
    await seed("Notes/plan.md", "v1");
    const old = (await raw.read("Notes/plan.md")).sha;
    await seed("Notes/plan.md", "v2 by the owner");
    const r = (await as(A, () =>
      handleVaultWrite({ path: "Notes/plan.md", content: "mine", sha: old })
    )) as ToolResult;
    expect(r.isError).toBe(true);
    expect(out(r)).toMatchObject({ reason: "changed", content: "v2 by the owner" });
    expect(await content("Notes/plan.md")).toBe("v2 by the owner");
  });

  it("case 4: overwrite: true replaces an unread note, says what it replaced, and is audited", async () => {
    await seed("Notes/plan.md", "v1");
    const prev = (await raw.read("Notes/plan.md")).sha;
    const r = await as(A, () =>
      handleVaultWrite({ path: "Notes/plan.md", content: "forced", overwrite: true })
    );
    const body = out(r);
    expect(body).toMatchObject({ success: true });
    expect(body.overwrote).toMatchObject({ previous_sha: prev, by: null });
    expect(String((body.overwrote as { recover: string }).recover)).toMatch(
      kind === "github" ? /history/ : kind === "drive" ? /version history/ : /previous: true/
    );
    expect(h.audit).toEqual([
      expect.objectContaining({
        deviceId: "dev_claude01",
        tool: "vault_write",
        outcome: "overwrote_unread",
        target: "Notes/plan.md",
        reason: "overwrite",
      }),
    ]);
  });

  it("two clients: A reads, B writes, A's blind write is refused with B's content, A's retry goes through", async () => {
    await seed("Notes/shared.md", "v0");
    await as(A, () => handleVaultRead({ path: "Notes/shared.md" }));
    await as(B, () => handleVaultRead({ path: "Notes/shared.md" }));
    await as(B, () => handleVaultWrite({ path: "Notes/shared.md", content: "B's version" }));

    const refused = (await as(A, () =>
      handleVaultWrite({ path: "Notes/shared.md", content: "A's version" })
    )) as ToolResult;
    expect(refused.isError).toBe(true);
    const body = out(refused);
    expect(String(body.content)).toContain("B's version");
    expect(body.last_change).toMatchObject({ by: "ChatGPT" });

    const retry = await as(A, () =>
      handleVaultWrite({ path: "Notes/shared.md", content: "A merged with B" })
    );
    expect(out(retry)).toMatchObject({ success: true });
    expect(await content("Notes/shared.md")).toContain("A merged with B");
  });

  it("what one client read never lets another write (reads are per client)", async () => {
    await seed("Notes/x.md", "v0");
    await as(A, () => handleVaultBatchRead({ paths: ["Notes/x.md"] }));
    const r = (await as(B, () =>
      handleVaultWrite({ path: "Notes/x.md", content: "B" })
    )) as ToolResult;
    expect(r.isError).toBe(true);
    // The same key used by another client software (another User-Agent) is another reader.
    const otherApp = {
      ...A,
      client: {
        name: "Cursor",
        kind: "app",
        declared: true,
        uaName: null,
        uaKind: "app",
        uaHash: "abcdef123456",
      },
    } as unknown as CallerMeta;
    const r2 = (await as(otherApp, () =>
      handleVaultWrite({ path: "Notes/x.md", content: "cursor" })
    )) as ToolResult;
    expect(r2.isError).toBe(true);
    const r3 = await as(A, () => handleVaultWrite({ path: "Notes/x.md", content: "A" }));
    expect((r3 as ToolResult).isError).toBeUndefined();
  });

  it("vault_delete: an unread note is refused once with its content; confirmed, it goes", async () => {
    await seed("Notes/old.md", "keep me?");
    const first = (await as(A, () => handleVaultDelete({ path: "Notes/old.md" }))) as ToolResult;
    expect(first.isError).toBe(true);
    expect(out(first)).toMatchObject({ reason: "unread", content: "keep me?" });
    expect(await content("Notes/old.md")).toBe("keep me?");
    const second = await as(A, () => handleVaultDelete({ path: "Notes/old.md" }));
    expect(out(second)).toMatchObject({ success: true, action: "deleted" });
    await expect(raw.read("Notes/old.md")).rejects.toThrow(/not found/i);
  });

  it("vault_move: replacing an unread destination is refused once; a read destination is replaced", async () => {
    await seed("Notes/a.md", "A note");
    await seed("Notes/b.md", "B note");
    const first = (await as(A, () =>
      handleVaultMove({ from: "Notes/a.md", to: "Notes/b.md", overwrite: true })
    )) as ToolResult;
    expect(first.isError).toBe(true);
    expect(out(first)).toMatchObject({ reason: "unread_destination", content: "B note" });
    expect(await content("Notes/b.md")).toBe("B note");
    const second = await as(A, () =>
      handleVaultMove({ from: "Notes/a.md", to: "Notes/b.md", overwrite: true })
    );
    expect(out(second)).toMatchObject({ success: true, action: "moved" });
    expect(await content("Notes/b.md")).toBe("A note");
  });

  it("save_article over an existing note this client has not read is refused with its content", async () => {
    await seed("Veille/article.md", "an older article");
    const vault = await as(A, async () => getCallerVaultBackend());
    await expect(
      as(A, () => vault.write("Veille/article.md", "new article", { tool: "save_article" }))
    ).rejects.toMatchObject({ name: "VaultWriteConflictError", details: { reason: "unread" } });
  });

  it("Protect unread notes off: the write goes through and says what it overwrote", async () => {
    await h.kv.set(VAULT_WRITES_KEY, JSON.stringify({ protectUnread: false }));
    await seed("Notes/plan.md", "the owner's text");
    const prev = (await raw.read("Notes/plan.md")).sha;
    const r = await as(A, () => handleVaultWrite({ path: "Notes/plan.md", content: "blind" }));
    const body = out(r);
    expect(body).toMatchObject({ success: true });
    expect(body.overwrote).toMatchObject({ previous_sha: prev });
    expect(h.audit[0]).toMatchObject({ reason: "protection_off" });
    if (kind === "kv") {
      const back = out(
        (await as(A, () =>
          handleVaultRead({ path: "Notes/plan.md", previous: true })
        )) as ToolResult
      );
      expect(back).toMatchObject({ previous: true, sha: prev, body: "the owner's text" });
    } else {
      const r2 = (await as(A, () =>
        handleVaultRead({ path: "Notes/plan.md", previous: true })
      )) as ToolResult;
      expect(r2.isError).toBe(true);
    }
  });

  it("a client that never passes sha, alone: one refusal per existing note never read, none on notes it read or wrote", async () => {
    await seed("Notes/one.md", "1");
    await seed("Notes/two.md", "2");
    let refusals = 0;
    const write = async (path: string, text: string) => {
      let r = (await as(A, () => handleVaultWrite({ path, content: text }))) as ToolResult;
      if (r.isError) {
        refusals++;
        r = (await as(A, () => handleVaultWrite({ path, content: text }))) as ToolResult;
      }
      expect(r.isError).toBeUndefined();
    };
    await write("Notes/one.md", "1a");
    await write("Notes/two.md", "2a");
    expect(refusals).toBe(2);
    await write("Notes/one.md", "1b");
    await write("Notes/new.md", "n");
    await write("Notes/new.md", "n2");
    await as(A, () => handleVaultRead({ path: "Notes/two.md" }));
    await write("Notes/two.md", "2b");
    expect(refusals).toBe(2);
  });
});

// ── WRT-03: appends ──────────────────────────────────────────────────

describe.each(KINDS)("WRT-03 on %s", (kind) => {
  beforeEach(() => use(kind));

  it("5 concurrent appends to the same note keep the 5 blocks", async () => {
    await seed("Journal/log.md", "# Log");
    const clients = [A, B, A, B, A];
    const results = await Promise.all(
      clients.map((m, i) =>
        as(m, () => handleVaultAppend({ path: "Journal/log.md", content: `block ${i}` }))
      )
    );
    for (const r of results) expect((r as ToolResult).isError).toBeUndefined();
    const text = await content("Journal/log.md");
    for (let i = 0; i < 5; i++) expect(text).toContain(`block ${i}`);
  });

  it("two clients creating today's note at once: one note, two blocks", async () => {
    const [ra, rb] = await Promise.all([
      as(A, () =>
        handleVaultAppend({
          path: "Inbox/2026-12-05.md",
          content: "from A",
          create_if_missing: true,
        })
      ),
      as(B, () =>
        handleVaultAppend({
          path: "Inbox/2026-12-05.md",
          content: "from B",
          create_if_missing: true,
        })
      ),
    ]);
    expect((ra as ToolResult).isError).toBeUndefined();
    expect((rb as ToolResult).isError).toBeUndefined();
    const text = await content("Inbox/2026-12-05.md");
    expect(text).toContain("from A");
    expect(text).toContain("from B");
    const listed = (await raw.tree("Inbox")).filter((f) => f.path.startsWith("Inbox/2026-12-05"));
    expect(listed).toHaveLength(1);
  });

  it("without create_if_missing a missing note is still refused (not found)", async () => {
    await expect(
      as(A, () => handleVaultAppend({ path: "Inbox/none.md", content: "x" }))
    ).rejects.toThrow(/not found/i);
  });

  it("an append is not subject to the unread rule, and does not count as reading the note", async () => {
    await seed("Journal/log.md", "# Log");
    const r = await as(A, () => handleVaultAppend({ path: "Journal/log.md", content: "more" }));
    expect((r as ToolResult).isError).toBeUndefined();
    const w = (await as(A, () =>
      handleVaultWrite({ path: "Journal/log.md", content: "rewrite" })
    )) as ToolResult;
    expect(w.isError).toBe(true);
  });
});

describe("WRT-03 — Drive's create-only across two instances keeps the oldest copy", () => {
  it("two instances create the same note: one copy stays, the other is refused", async () => {
    drive.addFolder("Inbox", driveFolder);
    const one = makeBackend("drive");
    const two = makeBackend("drive");
    const results = await Promise.allSettled([
      one.write("Inbox/today.md", "first", { createOnly: true }),
      two.write("Inbox/today.md", "second", { createOnly: true }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ name: "VaultConflictError" });
    const live = Object.keys(drive.snapshot(driveFolder));
    expect(live).toEqual(["Inbox/today.md"]);
  });
});

describe("WRT-01/03 — KV across two instances (Upstash): SET NX and compare-and-set", () => {
  it("two instances creating the same note: one wins; two versioned writes: one wins", async () => {
    const shared = makeSharedKV().kv as unknown as KVStore;
    const one = createKvVaultBackend(() => shared);
    const two = createKvVaultBackend(() => shared);
    const created = await Promise.allSettled([
      one.write("Inbox/today.md", "first", { createOnly: true }),
      two.write("Inbox/today.md", "second", { createOnly: true }),
    ]);
    expect(created.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const v = (await one.read("Inbox/today.md")).sha;
    const written = await Promise.allSettled([
      one.write("Inbox/today.md", "from one", { expectedVersion: v }),
      two.write("Inbox/today.md", "from two", { expectedVersion: v }),
    ]);
    expect(written.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(written.find((r) => r.status === "rejected")).toMatchObject({
      reason: { name: "VaultConflictError" },
    });
  });
});

// ── WRT-02: branch races on GitHub ───────────────────────────────────

describe("WRT-02 — GitHub branch race", () => {
  beforeEach(() => use("github"));

  it("two simultaneous writes on two different notes both succeed (the race is retried)", async () => {
    await seed("Notes/a.md", "a");
    await seed("Notes/b.md", "b");
    await as(A, () => handleVaultRead({ path: "Notes/a.md" }));
    await as(B, () => handleVaultRead({ path: "Notes/b.md" }));
    // The first PUT of each note loses the race on the branch (409, the note unchanged).
    const before = gh.calls.length;
    const raced = new Set<string>();
    gh.onRequest = (call) => {
      if (call.method === "PUT" && !raced.has(call.path)) {
        raced.add(call.path);
        return new Response(JSON.stringify({ message: "is at abc but expected def" }), {
          status: 409,
        });
      }
    };
    const [ra, rb] = await Promise.all([
      as(A, () => handleVaultWrite({ path: "Notes/a.md", content: "a2" })),
      as(B, () => handleVaultWrite({ path: "Notes/b.md", content: "b2" })),
    ]);
    expect(out(ra)).toMatchObject({ success: true });
    expect(out(rb)).toMatchObject({ success: true });
    expect(await content("Notes/a.md")).toContain("a2");
    expect(await content("Notes/b.md")).toContain("b2");
    expect(gh.calls.slice(before).filter((c) => c.method === "PUT")).toHaveLength(4);
  });

  it("a conflict on the note itself is not retried", async () => {
    await seed("Notes/a.md", "a");
    await as(A, () => handleVaultRead({ path: "Notes/a.md" }));
    const before = gh.calls.length;
    let once = false;
    gh.onRequest = (call) => {
      if (call.method === "PUT" && !once) {
        once = true;
        gh.edit(REPO, { "Notes/a.md": "changed meanwhile" });
      }
    };
    const r = (await as(A, () =>
      handleVaultWrite({ path: "Notes/a.md", content: "mine" })
    )) as ToolResult;
    expect(r.isError).toBe(true);
    expect(out(r)).toMatchObject({ reason: "changed", content: "changed meanwhile" });
    expect(gh.calls.slice(before).filter((c) => c.method === "PUT")).toHaveLength(1);
  });
});

// ── WRT-04 / 05 / 06: the commit identity ─────────────────────────────

describe("WRT-04/05/06 — commit author, message and trailers", () => {
  beforeEach(() => use("github"));

  /** Every commit request: Contents PUT / DELETE, and Git Data commits (a move is one, lot B). */
  function puts() {
    return gh.calls.filter(
      (c) =>
        c.method === "PUT" ||
        c.method === "DELETE" ||
        (c.method === "POST" && c.path.endsWith("/git/commits"))
    );
  }

  it("default (no setting: existing instances too): author is the client, committer untouched, trailers, readable message", async () => {
    await as(A, () => handleVaultWrite({ path: "Projects/plan.md", content: "x" }));
    const body = puts()[0]!.body as Record<string, unknown>;
    expect(body.author).toEqual({
      name: "Claude via Doggybrain",
      email: "client-devclaude01@users.noreply.doggybrain.invalid",
    });
    expect(body.committer).toBeUndefined();
    expect(body.message).toBe(
      "Claude: vault_write Projects/plan.md\n\nDoggybrain-Client: dev_claude01\nDoggybrain-Tool: vault_write"
    );
    // vault_recent returns the client as the author.
    const recent = out(await as(A, () => handleVaultRecent({ n: 5 })));
    expect((recent.notes as Array<{ path: string; author: string }>)[0]).toMatchObject({
      path: "Projects/plan.md",
      author: "Claude via Doggybrain",
    });
  });

  it("a message given by the client stays the subject; the trailers are added; appends, deletes and moves are named too", async () => {
    await as(A, () =>
      handleVaultWrite({ path: "Projects/plan.md", content: "x", message: "Plan the launch" })
    );
    await as(A, () => handleVaultAppend({ path: "Projects/plan.md", content: "more" }));
    await as(A, () => handleVaultMove({ from: "Projects/plan.md", to: "Projects/launch.md" }));
    await as(A, () => handleVaultDelete({ path: "Projects/launch.md" }));
    const messages = puts().map((c) => String((c.body as { message: string }).message));
    expect(messages[0]).toBe(
      "Plan the launch\n\nDoggybrain-Client: dev_claude01\nDoggybrain-Tool: vault_write"
    );
    expect(messages[1]!.split("\n")[0]).toBe("Claude: vault_append Projects/plan.md");
    expect(messages[2]!.split("\n")[0]).toBe(
      "Claude: vault_move Projects/plan.md → Projects/launch.md"
    );
    expect(messages.at(-1)!.split("\n")[0]).toBe("Claude: vault_delete Projects/launch.md");
    for (const m of messages) {
      expect(m).not.toMatch(/via Doggybrain/);
      expect(m).toMatch(/Doggybrain-Client: dev_claude01/);
    }
    for (const c of puts()) {
      expect((c.body as { author?: { name: string } }).author?.name).toBe("Claude via Doggybrain");
    }
  });

  it("the label is cleaned and the subject stays within 72 characters (path cut in the middle)", () => {
    expect(cleanClientLabel("Evil <x@y>\nname")).toBe("Evil x@y name");
    expect(cleanClientLabel("x".repeat(80))).toHaveLength(60);
    const long = `Projects/${"deep/".repeat(20)}note.md`;
    const subject = defaultCommitSubject("Claude", "vault_write", long);
    expect(subject.length).toBeLessThanOrEqual(72);
    expect(subject).toMatch(/^Claude: vault_write Projects\/deep[\w/]*…[\w/]*\/note\.md$/);
    const writer = vaultWriterOf({
      ...A,
      label: "Bad <name>",
    } as CallerMeta)!;
    expect(commitAuthorOf(writer, "dev_claude01").name).toBe("Bad name via Doggybrain");
    // A key without a name of its own: the name its app declares, marked as such.
    const main = vaultWriterOf({
      ...A,
      label: null,
      client: { name: "Claude Code", uaHash: null },
    } as unknown as CallerMeta)!;
    expect(main.label).toBe("Claude Code (self-reported)");
  });

  it("switch off (the token owner): the commits are exactly as before lot A", async () => {
    await h.kv.set(VAULT_WRITES_KEY, JSON.stringify({ commitAuthor: "owner" }));
    await as(A, () => handleVaultWrite({ path: "Projects/plan.md", content: "x" }));
    await as(A, () => handleVaultAppend({ path: "Projects/plan.md", content: "more" }));
    await as(A, () => handleVaultMove({ from: "Projects/plan.md", to: "Projects/launch.md" }));
    const [w, a, m] = puts().map((c) => c.body as Record<string, unknown>);
    expect(w!.author).toBeUndefined();
    expect(w!.message).toBe("Update via Doggybrain");
    expect(a!.message).toBe("Append to Projects/plan.md via Doggybrain");
    expect(m!.message).toBe("Move Projects/plan.md → Projects/launch.md via Doggybrain");
    for (const c of puts()) expect(JSON.stringify(c.body)).not.toMatch(/Claude|Doggybrain-Client/);
  });

  it("public repository: a warning while the client is the author, none once switched off", async () => {
    gh.repos.get(REPO)!.meta.private = false;
    const on = await vaultWritesStatus();
    expect(on).toMatchObject({ storage: "github", public: true, warning: PUBLIC_REPO_WARNING });
    await h.kv.set(VAULT_WRITES_KEY, JSON.stringify({ commitAuthor: "owner" }));
    expect(await vaultWritesStatus()).toMatchObject({ public: true, warning: null });
    gh.repos.get(REPO)!.meta.private = true;
    await h.kv.delete(VAULT_WRITES_KEY);
    expect(await vaultWritesStatus()).toMatchObject({ public: false, warning: null });
    expect(publicRepoWarning({ commitAuthor: "client" }, null)).toBeNull();
  });
});

// ── WRT-07: recent authors on KV and Drive ────────────────────────────

describe.each(["kv", "drive"] as const)("WRT-07 on %s", (kind) => {
  beforeEach(() => use(kind));

  it("vault_recent names the client that wrote each note, like GitHub", async () => {
    await as(A, () => handleVaultWrite({ path: "Notes/a.md", content: "a" }));
    await as(B, () => handleVaultWrite({ path: "Notes/b.md", content: "b" }));
    await seed("Notes/c.md", "outside Doggybrain");
    const notes = out(await as(A, () => handleVaultRecent({ n: 10 }))).notes as Array<{
      path: string;
      author: string;
      version?: string;
    }>;
    const by = Object.fromEntries(notes.map((n) => [n.path, n.author]));
    expect(by["Notes/a.md"]).toBe("Claude via Doggybrain");
    expect(by["Notes/b.md"]).toBe("ChatGPT via Doggybrain");
    expect(by["Notes/c.md"]).not.toMatch(/via Doggybrain/);
    for (const n of notes) expect(n.version).toBeUndefined();
  });
});

// ── The server memory ─────────────────────────────────────────────────

describe("Lot A — what the server remembers is per client, bounded, tenant-scoped", () => {
  beforeEach(() => use("kv"));

  it("reads are remembered per client for 7 days, last writers for 30, under hashed paths", async () => {
    await seed("Private/secret-name.md", "x");
    await as(A, () => handleVaultRead({ path: "Private/secret-name.md" }));
    await as(A, () => handleVaultWrite({ path: "Private/secret-name.md", content: "y" }));
    const mem = h.kv as unknown as ReturnType<typeof makeMemoryKV>;
    const keys = [...mem.store.keys()];
    const seen = keys.filter((k) => k.startsWith(SEEN_KEY_PREFIX));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^vault:seen:dev_claude01:[0-9a-f]{32}$/);
    for (const k of keys) expect(k).not.toContain("secret-name");
  });

  it("the TTLs bound the memory", () => {
    expect(SEEN_TTL_SECONDS).toBe(7 * 24 * 3600);
    expect(LAST_WRITER_TTL_SECONDS).toBe(30 * 24 * 3600);
  });

  it("the concurrency layer only uses the tenant's KV (never the global one), and its keys are never exported", async () => {
    const src = readFileSync(join(__dirname, "..", "concurrency.ts"), "utf-8");
    expect(src).not.toMatch(/(?<![.\w])getKVStore\s*\(/);
    expect(src).toMatch(/getContextKVStore\(\)/);
    const { isEphemeralKey } = await import("@/core/backup");
    const { isExcludedFromExport } = await import("@/core/full-export");
    for (const k of [
      "vault:seen:dev_x:abc",
      "vault:lastwriter:abc",
      "vault:prev:abc",
      "vault:batchretry:key-x:abc",
      "tenant:acme:vault:seen:dev_x:abc",
    ]) {
      expect(isEphemeralKey(k), k).toBe(true);
      expect(isExcludedFromExport(k), k).toBe(true);
    }
    // The setting itself is configuration (exported).
    expect(isEphemeralKey(VAULT_WRITES_KEY)).toBe(false);
  });

  it("another tenant's reads do not count (each tenant has its own store)", async () => {
    await seed("Notes/x.md", "v0");
    await as(A, () => handleVaultRead({ path: "Notes/x.md" }));
    h.kv = makeMemoryKV() as unknown as KVStore; // the same client id, another tenant
    const r = (await as(A, () =>
      handleVaultWrite({ path: "Notes/x.md", content: "v1" })
    )) as ToolResult;
    expect(r.isError).toBe(true);
  });

  it("without a token (the owner on loopback) writes are unchanged", async () => {
    await seed("Notes/x.md", "v0");
    const r = await handleVaultWrite({ path: "Notes/x.md", content: "v1" });
    expect((r as ToolResult).isError).toBeUndefined();
  });
});
