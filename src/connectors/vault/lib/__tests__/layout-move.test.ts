/**
 * Vault spec lot C — LAY-09 (one commit per move set on GitHub, never
 * forced) and LAY-05 (the "Reorganize" migration): on a fake GitHub (the
 * owner's case: 480 notes = 2 commits), on KV and on a fake Drive; the plan
 * before anything moves, conflicts refused, interruption then resume, the
 * zones rewritten, the switch last, cancel half-way, and the undo.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { KVStore } from "@/core/kv-store";
import {
  DEFAULT_LAYOUT,
  deriveLayout,
  type LayoutMapping,
  type VaultLayout,
} from "@/core/vault-layout";
import { LAYOUT_JOB_KEY, REORGANIZING_PHASES } from "@/core/vault-layout-store";
import type { DatedVaultBackend, VaultBackendKind } from "../backend";
import { createKvVaultBackend } from "../kv-backend";
import { createGithubVaultBackend, type GithubVaultBackend } from "../github-backend";
import { createDriveVaultBackend } from "../drive-backend";
import { commitMoveSet, MoveSetConflictError } from "../github-moveset";
import {
  cancelLayoutMove,
  planLayoutMove,
  planLayoutRollback,
  readLayoutMoveJob,
  startLayoutMove,
  stepLayoutMove,
  LayoutMoveError,
  type LayoutMoveDeps,
  type LayoutMoveJob,
  skipFailedLayoutMoves,
  type ZoneExposure,
  type ZoneRewrite,
} from "../layout-move";
import { makeMemoryKV } from "./memory-kv";
import { FakeGitHub } from "../../../../../tests/helpers/fake-github";
import { FakeGoogleDrive } from "../../../../../tests/helpers/fake-google-drive";

const REPO = "me/notes";
const BRAIN: VaultLayout = deriveLayout("_brain/");

let gh: FakeGitHub;
let drive: FakeGoogleDrive;
let driveFolder: string;
let vaultKv: ReturnType<typeof makeMemoryKV>;
let jobKv: ReturnType<typeof makeMemoryKV>;
let backends: Record<VaultBackendKind, DatedVaultBackend>;
let storage: VaultBackendKind;
let layout: VaultLayout;
let contextSetting: string | null;
let zones: Record<string, string[]>;
let indexed: Array<{ from: string; to: string }>;
let exposures: ZoneExposure[];

function deps(): LayoutMoveDeps {
  return {
    kv: () => jobKv as KVStore,
    storage: () => storage,
    vault: () => backends[storage],
    commitMoveSet: (items, message) =>
      (backends.github as GithubVaultBackend).run(() => commitMoveSet(items, message)),
    indexMoved: async (moves) => {
      indexed.push(...moves);
    },
    currentLayout: async () => layout,
    saveLayout: async (l) => {
      layout = l;
    },
    setContextPath: async (p) => {
      contextSetting = p;
    },
    // Two clients: Captain outside the agents folder, a chief of staff inside it.
    zones: async (mappings: readonly LayoutMapping[], apply: boolean) => {
      const out: ZoneRewrite[] = [];
      for (const [id, zone] of Object.entries(zones)) {
        const to = zone.map((f) => {
          const m = mappings.find((x) => x.kind === "folder" && f.startsWith(x.from));
          return m ? `${m.to}${f.slice(m.from.length)}` : f;
        });
        if (to.some((f, i) => f !== zone[i])) {
          out.push({ kind: "client", id, name: id, field: "vaultWrite", from: zone, to });
          if (apply) zones[id] = to;
        }
      }
      return out;
    },
    exposures: async () => exposures,
    skillsCiting: async (folders) =>
      folders.includes("Inbox/")
        ? [{ id: "old_remember", name: "Old remember", cites: ["Inbox/"] }]
        : [],
  };
}

beforeEach(() => {
  gh = new FakeGitHub();
  gh.addRepo(REPO);
  gh.edit(REPO, { "README.md": "outside the vault folder" }, "init");
  vi.stubGlobal("fetch", gh.fetch);
  drive = new FakeGoogleDrive();
  driveFolder = drive.addFolder("Brain");
  vaultKv = makeMemoryKV();
  jobKv = makeMemoryKV({ shared: true });
  storage = "github";
  layout = { ...DEFAULT_LAYOUT };
  contextSetting = null;
  zones = { captain: ["Captain/"], cos: ["Agents/cos/"] };
  indexed = [];
  exposures = [];
  backends = {
    kv: createKvVaultBackend(() => vaultKv),
    github: createGithubVaultBackend(() => ({
      pat: "t",
      repo: REPO,
      branch: "main",
      root: "vault",
    })),
    drive: createDriveVaultBackend({
      config: () => ({ account: "me", folderId: driveFolder }),
      token: async () => "token",
      fetch: drive.fetch as typeof fetch,
      sleep: async () => undefined,
      treeTtlMs: 0,
    }),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The owner's vault on GitHub (one commit), under the repository's `vault/` folder. */
function seedGithub(files: Record<string, string>): void {
  const head = gh.getRef(REPO, "heads/main")!;
  const current = gh.files(REPO, head);
  for (const [p, c] of Object.entries(files)) current[`vault/${p}`] = c;
  gh.setRef(REPO, "heads/main", gh.commit(REPO, current, "seed", head));
}

function repoFiles(): Record<string, string> {
  return gh.files(REPO, gh.getRef(REPO, "heads/main")!);
}

async function runToEnd(job: LayoutMoveJob): Promise<LayoutMoveJob> {
  let j: LayoutMoveJob | null = job;
  for (let i = 0; i < 100 && j && j.phase !== "done"; i++) j = await stepLayoutMove(deps());
  return j!;
}

describe("LAY-09 — a move set is one commit on GitHub, never forced", () => {
  it("300 moves = one commit, fast-forward, under 30 s", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 300; i++) files[`Memory/n${i}.md`] = `fact ${i}`;
    seedGithub(files);
    const before = gh.getRef(REPO, "heads/main")!;
    gh.calls = [];
    const t0 = Date.now();
    const r = await (backends.github as GithubVaultBackend).run(() =>
      commitMoveSet(
        Object.keys(files).map((p) => ({ from: p, to: `_brain/memory/${p.slice(7)}` })),
        "Doggybrain: reorganize vault layout (1/1)"
      )
    );
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(r.moved).toBe(300);
    const head = gh.getRef(REPO, "heads/main")!;
    expect(gh.commitInfo(REPO, head)!.parents).toEqual([before]);
    expect(gh.commitInfo(REPO, head)!.message).toBe("Doggybrain: reorganize vault layout (1/1)");
    const after = repoFiles();
    expect(after["vault/_brain/memory/n42.md"]).toBe("fact 42");
    expect(Object.keys(after).some((p) => p.startsWith("vault/Memory/"))).toBe(false);
    expect(after["README.md"]).toBe("outside the vault folder");
    // One tree, one commit, one ref update — no per-file PUT, never `force`.
    const writes = gh.writes();
    expect(writes.map((c) => c.method)).toEqual(["POST", "POST", "PATCH"]);
    expect((writes[2]!.body as Record<string, unknown>).force).toBeUndefined();
  });

  it("the head moved on another path meanwhile: rebuilt on the new head, both changes kept", async () => {
    seedGithub({ "Memory/a.md": "a", "Notes/x.md": "x" });
    let raced = false;
    gh.onRequest = (call) => {
      if (!raced && call.method === "PATCH") {
        raced = true;
        gh.edit(REPO, { "vault/Notes/y.md": "pushed from Obsidian" }, "obsidian");
      }
    };
    const r = await (backends.github as GithubVaultBackend).run(() =>
      commitMoveSet([{ from: "Memory/a.md", to: "_brain/memory/a.md" }], "move")
    );
    expect(r.moved).toBe(1);
    const after = repoFiles();
    expect(after["vault/_brain/memory/a.md"]).toBe("a");
    expect(after["vault/Notes/y.md"]).toBe("pushed from Obsidian");
    expect(after["vault/Memory/a.md"]).toBeUndefined();
  });

  it("the head moved on a path of the set: conflict, nothing written", async () => {
    seedGithub({ "Memory/a.md": "a" });
    let raced = false;
    gh.onRequest = (call) => {
      if (!raced && call.method === "PATCH") {
        raced = true;
        gh.edit(REPO, { "vault/Memory/a.md": "changed in Obsidian" }, "obsidian");
      }
    };
    const head = () => gh.getRef(REPO, "heads/main");
    await expect(
      (backends.github as GithubVaultBackend).run(() =>
        commitMoveSet([{ from: "Memory/a.md", to: "_brain/memory/a.md" }], "move")
      )
    ).rejects.toBeInstanceOf(MoveSetConflictError);
    const after = repoFiles();
    expect(after["vault/Memory/a.md"]).toBe("changed in Obsidian");
    expect(after["vault/_brain/memory/a.md"]).toBeUndefined();
    expect(gh.commitInfo(REPO, head()!)!.message).toBe("obsidian");
  });

  it("a destination already taken or a source changed since the plan: refused before any write", async () => {
    seedGithub({ "Memory/a.md": "a", "_brain/memory/a.md": "other" });
    gh.calls = [];
    const run = (items: Parameters<typeof commitMoveSet>[0]) =>
      (backends.github as GithubVaultBackend).run(() => commitMoveSet(items, "move"));
    await expect(run([{ from: "Memory/a.md", to: "_brain/memory/a.md" }])).rejects.toMatchObject({
      reason: "destination_exists",
    });
    await expect(
      run([{ from: "Memory/a.md", to: "_brain/memory/b.md", sha: "0".repeat(40) }])
    ).rejects.toMatchObject({
      reason: "source_changed",
    });
    expect(gh.writes()).toEqual([]);
  });

  it("a set already applied (repeated after an interruption) writes nothing", async () => {
    seedGithub({ "Memory/a.md": "a" });
    const run = () =>
      (backends.github as GithubVaultBackend).run(() =>
        commitMoveSet([{ from: "Memory/a.md", to: "_brain/memory/a.md" }], "move")
      );
    await run();
    gh.calls = [];
    expect(await run()).toEqual({ commit: null, moved: 0, already: 1 });
    expect(gh.writes()).toEqual([]);
  });

  it("no code ever forces a ref update", () => {
    const root = join(__dirname, "..", "..", "..", "..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name !== "__tests__" && name !== "node_modules") walk(p);
        } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
          if (/force\s*:\s*true/.test(readFileSync(p, "utf-8"))) hits.push(p);
        }
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});

describe("LAY-05 — Reorganize on GitHub (the owner's case)", () => {
  function ownerVault(): Record<string, string> {
    const files: Record<string, string> = {
      "System/context.md": "# About me",
      "Inbox/2026-12-01.md": "- a daily note",
      "Captain/journal.md": "captain's own folder",
      "Projects/acme.md": "# Acme",
    };
    for (let i = 0; i < 470; i++) files[`Memory/subject-${i}.md`] = `# S${i}\n- [fact] ${i}`;
    for (let i = 0; i < 7; i++) files[`Agents/cos/state-${i}.md`] = `state ${i}`;
    return files;
  }

  it("480 notes to _brain/ in 2 commits, daily folder Journal/ left alone, zones rewritten, layout saved last", async () => {
    seedGithub(ownerVault());
    const to = { ...BRAIN, dailyDir: "Journal/" };
    const plan = await planLayoutMove(deps(), { to });
    // The plan writes nothing.
    expect(gh.writes()).toEqual([]);
    expect(plan.phase).toBe("ready");
    expect(plan.report.moves).toBe(478);
    expect(plan.batches).toBe(2);
    expect(plan.report.byMapping.map((m) => [m.what, m.files])).toEqual([
      ["memory", 470],
      ["agents", 7],
      ["context", 1],
    ]);
    expect(plan.report.conflicts).toEqual([]);
    // Everything of the classic system folders moves: nothing to warn about.
    expect(plan.report.warnings).toEqual([]);
    expect(plan.report.zones).toEqual([
      expect.objectContaining({ id: "cos", from: ["Agents/cos/"], to: ["_brain/agents/cos/"] }),
    ]);
    expect(plan.report.contextSetting).toEqual({
      from: "System/context.md",
      to: "_brain/context.md",
    });
    expect(plan.report.skills.map((s) => s.id)).toEqual(["old_remember"]);
    expect(layout).toEqual(DEFAULT_LAYOUT);

    // Interrupted after the first batch, resumed in another invocation.
    let job = await startLayoutMove(deps(), { maxItems: 1 });
    expect(job.phase).toBe("move");
    expect(job.commits).toHaveLength(1);
    expect(REORGANIZING_PHASES).toContain(job.phase);
    expect(layout).toEqual(DEFAULT_LAYOUT); // not switched before the last commit
    expect(zones.cos).toEqual(["Agents/cos/"]);
    job = await runToEnd(job);

    expect(job.phase).toBe("done");
    expect(job.commits).toHaveLength(2);
    const commits = job.commits.map((c) => gh.commitInfo(REPO, c)!.message);
    expect(commits).toEqual([
      "Doggybrain: reorganize vault layout (1/2)",
      "Doggybrain: reorganize vault layout (2/2)",
    ]);
    const after = repoFiles();
    expect(Object.keys(after).filter((p) => p.startsWith("vault/Memory/"))).toEqual([]);
    expect(after["vault/_brain/memory/subject-7.md"]).toBe("# S7\n- [fact] 7");
    expect(after["vault/_brain/context.md"]).toBe("# About me");
    expect(after["vault/_brain/agents/cos/state-3.md"]).toBe("state 3");
    // The user's own folders stay where they are.
    expect(after["vault/Inbox/2026-12-01.md"]).toBe("- a daily note");
    expect(after["vault/Captain/journal.md"]).toBe("captain's own folder");
    expect(layout).toEqual(to);
    expect(contextSetting).toBe("_brain/context.md");
    expect(zones).toEqual({ captain: ["Captain/"], cos: ["_brain/agents/cos/"] });
    expect(indexed).toHaveLength(478);
    expect(indexed).toContainEqual({
      from: "Memory/subject-7.md",
      to: "_brain/memory/subject-7.md",
    });
  });

  it("refuses to start while a destination is taken", async () => {
    seedGithub({ "Memory/a.md": "a", "_brain/memory/a.md": "already there" });
    const plan = await planLayoutMove(deps(), { to: BRAIN });
    expect(plan.report.conflicts).toEqual([{ from: "Memory/a.md", to: "_brain/memory/a.md" }]);
    await expect(startLayoutMove(deps())).rejects.toBeInstanceOf(LayoutMoveError);
    expect(gh.writes()).toEqual([]);
    expect(layout).toEqual(DEFAULT_LAYOUT);
  });

  it("refuses a dot folder and a folder moved inside itself", async () => {
    await expect(planLayoutMove(deps(), { to: deriveLayout(".brain/") })).rejects.toThrow(/dot/);
    await expect(
      planLayoutMove(deps(), { to: { ...DEFAULT_LAYOUT, memoryDir: "Memory/facts/" } })
    ).rejects.toThrow(/inside itself/);
  });

  it("undo: the same plan the other way, then the classic layout again", async () => {
    seedGithub({ "Memory/a.md": "a", "Agents/cos/s.md": "s", "System/context.md": "me" });
    await planLayoutMove(deps(), { to: BRAIN });
    await runToEnd(await startLayoutMove(deps()));
    expect(layout.systemDir).toBe("_brain/");
    const undo = await planLayoutRollback(deps());
    expect(undo.kind).toBe("rollback");
    expect(undo.report.moves).toBe(3);
    const done = await runToEnd(await startLayoutMove(deps()));
    expect(done.commits.map((c) => gh.commitInfo(REPO, c)!.message)).toEqual([
      "Doggybrain: undo vault reorganization (1/1)",
    ]);
    expect(layout).toEqual(DEFAULT_LAYOUT);
    expect(repoFiles()["vault/Memory/a.md"]).toBe("a");
    expect(zones.cos).toEqual(["Agents/cos/"]);
    await expect(planLayoutRollback(deps())).rejects.toThrow(/no reorganization to undo/);
  });
});

describe("LAY-05 — KV and Drive: one move at a time, resumable", () => {
  it.each<VaultBackendKind>(["kv", "drive"])(
    "%s: interrupted, resumed, then switched",
    async (kind) => {
      storage = kind;
      const v = backends[kind];
      for (let i = 0; i < 9; i++) await v.write(`Memory/s${i}.md`, `fact ${i}`);
      await v.write("Agents/cos/state.md", "state");
      await v.write("System/context.md", "me");
      await v.write("Notes/keep.md", "keep");
      const plan = await planLayoutMove(deps(), { to: BRAIN });
      expect(plan.report.moves).toBe(11);
      let job = await startLayoutMove(deps(), { maxItems: 4 });
      expect(job.phase).toBe("move");
      expect(job.cursor).toBe(4);
      // An interruption after a move but before the cursor was saved: repeated safely.
      const raw = JSON.parse((await (jobKv as KVStore).get(LAYOUT_JOB_KEY))!) as LayoutMoveJob;
      raw.cursor = 2;
      await (jobKv as KVStore).set(LAYOUT_JOB_KEY, JSON.stringify(raw));
      job = await runToEnd(raw);
      expect(job.phase).toBe("done");
      expect(job.failures).toEqual([]);
      expect(job.progress.failed).toBe(0);
      expect(job.progress.already).toBe(2);
      const paths = (await v.tree()).map((f) => f.path).sort();
      expect(paths).toEqual(
        [
          "Notes/keep.md",
          "_brain/agents/cos/state.md",
          "_brain/context.md",
          ...Array.from({ length: 9 }, (_, i) => `_brain/memory/s${i}.md`),
        ].sort()
      );
      expect((await v.read("_brain/memory/s3.md")).content).toBe("fact 3");
      expect(layout.systemDir).toBe("_brain/");
    }
  );

  it("cancel half-way moves back what was moved, the layout never changed", async () => {
    storage = "kv";
    const v = backends.kv;
    for (let i = 0; i < 6; i++) await v.write(`Memory/s${i}.md`, `fact ${i}`);
    await planLayoutMove(deps(), { to: BRAIN });
    await startLayoutMove(deps(), { maxItems: 4 });
    const back = await cancelLayoutMove(deps());
    expect(back?.kind).toBe("cancel");
    // Every planned move goes back (those never made read as already in place).
    expect(back?.items).toBe(6);
    await runToEnd(back!);
    const paths = (await v.tree()).map((f) => f.path).sort();
    expect(paths).toEqual(Array.from({ length: 6 }, (_, i) => `Memory/s${i}.md`));
    expect(layout).toEqual(DEFAULT_LAYOUT);
    expect(zones.cos).toEqual(["Agents/cos/"]);
    expect((await readLayoutMoveJob(jobKv as KVStore))?.phase).toBe("done");
  });

  it("a vault in _brain/ that still holds a classic Memory/ folder: the plan says so", async () => {
    storage = "kv";
    layout = { ...BRAIN };
    await backends.kv.write("Memory/old.md", "an old fact note");
    await backends.kv.write("Inbox/2026-12-01.md", "day");
    const plan = await planLayoutMove(deps(), {
      to: { ...BRAIN, dailyDir: "Journal/" },
      moveDaily: true,
    });
    expect(plan.report.warnings.join(" ")).toMatch(
      /1 file in Memory\/, a folder of the classic layout/
    );
  });

  it("only the daily folder changes and it is ticked: daily notes move too", async () => {
    storage = "kv";
    await backends.kv.write("Inbox/2026-12-01.md", "day");
    const plan = await planLayoutMove(deps(), {
      to: { ...DEFAULT_LAYOUT, dailyDir: "Journal/" },
      moveDaily: true,
    });
    expect(plan.report.byMapping.map((m) => m.what)).toEqual(["daily"]);
    await runToEnd(await startLayoutMove(deps()));
    expect((await backends.kv.read("Journal/2026-12-01.md")).content).toBe("day");
    expect(layout.dailyDir).toBe("Journal/");
  });
});

describe("review — a move never leaves notes unprotected", () => {
  it("1. KV: a failed move is retried before the switch, never skipped silently", async () => {
    storage = "kv";
    const v = backends.kv;
    for (let i = 0; i < 6; i++) await v.write(`Memory/s${i}.md`, `fact ${i}`);
    let failures = 2;
    const realMove = v.move.bind(v);
    v.move = async (from, to, opts) => {
      if (from === "Memory/s3.md" && failures-- > 0) throw new Error("KV blip");
      return realMove(from, to, opts);
    };
    await planLayoutMove(deps(), { to: BRAIN });
    await expect(startLayoutMove(deps())).rejects.toThrow(/could not be moved/);
    let job = (await readLayoutMoveJob(jobKv as KVStore))!;
    expect(job.phase).toBe("move");
    expect(job.progress.failed).toBe(1);
    expect(layout).toEqual(DEFAULT_LAYOUT);
    // Still failing on the retry: the switch waits.
    await expect(stepLayoutMove(deps())).rejects.toThrow(/could not be moved/);
    expect(layout).toEqual(DEFAULT_LAYOUT);
    // It works now: moved, then the switch.
    job = (await stepLayoutMove(deps()))!;
    expect(job.phase).toBe("done");
    expect((await v.read("_brain/memory/s3.md")).content).toBe("fact 3");
    expect((await v.tree()).some((f) => f.path.startsWith("Memory/"))).toBe(false);
  });

  it("1. KV: the owner may skip a note that cannot move; it is reported, then the switch", async () => {
    storage = "kv";
    const v = backends.kv;
    await v.write("Memory/a.md", "a");
    await v.write("Memory/stuck.md", "stuck");
    const realMove = v.move.bind(v);
    v.move = async (from, to, opts) => {
      if (from === "Memory/stuck.md") throw new Error("refused");
      return realMove(from, to, opts);
    };
    await planLayoutMove(deps(), { to: BRAIN });
    await expect(startLayoutMove(deps())).rejects.toThrow(/could not be moved/);
    const skipped = await skipFailedLayoutMoves(deps());
    expect(skipped.report.warnings.join(" ")).toContain("Memory/stuck.md");
    const done = await runToEnd(skipped);
    expect(done.phase).toBe("done");
    expect(layout.systemDir).toBe("_brain/");
    expect((await v.read("Memory/stuck.md")).content).toBe("stuck");
  });

  it("1. KV: a copy whose original could not be removed is finished on the retry (no duplicate)", async () => {
    storage = "kv";
    const v = backends.kv;
    await v.write("Memory/a.md", "a");
    const realDelete = v.delete.bind(v);
    let once = true;
    const realMove = v.move.bind(v);
    v.move = async (from, to, opts) => {
      if (once) {
        once = false;
        await v.write(to, (await v.read(from)).content);
        return { from, to, deleteError: "delete failed" };
      }
      return realMove(from, to, opts);
    };
    await planLayoutMove(deps(), { to: BRAIN });
    await expect(startLayoutMove(deps())).rejects.toThrow(/could not be moved/);
    v.delete = realDelete;
    const job = (await stepLayoutMove(deps()))!;
    expect(job.phase).toBe("done");
    expect((await v.tree()).map((f) => f.path)).toEqual(["_brain/memory/a.md"]);
  });

  it("2. notes arriving after the plan (before start, and during the move) move before the switch", async () => {
    storage = "kv";
    const v = backends.kv;
    for (let i = 0; i < 6; i++) await v.write(`Memory/s${i}.md`, `fact ${i}`);
    await planLayoutMove(deps(), { to: BRAIN });
    await v.write("Memory/after-plan.md", "written between plan and start");
    let job = await startLayoutMove(deps(), { maxItems: 4 });
    expect(job.report.moves).toBe(7);
    await v.write("Agents/cos/obsidian.md", "pushed during the move");
    job = await runToEnd(job);
    expect(job.phase).toBe("done");
    const paths = (await v.tree()).map((f) => f.path);
    expect(paths).toContain("_brain/memory/after-plan.md");
    expect(paths).toContain("_brain/agents/cos/obsidian.md");
    expect(paths.some((p) => p.startsWith("Memory/") || p.startsWith("Agents/"))).toBe(false);
  });

  it("2. GitHub: a note pushed during the move is swept into the last commit", async () => {
    seedGithub({ "Memory/a.md": "a", "Memory/b.md": "b" });
    await planLayoutMove(deps(), { to: BRAIN });
    let pushed = false;
    gh.onRequest = (call) => {
      if (!pushed && call.method === "PATCH") {
        pushed = true;
        gh.edit(REPO, { "vault/Memory/late.md": "late" }, "obsidian");
      }
    };
    let job = await startLayoutMove(deps());
    job = await runToEnd(job);
    expect(job.phase).toBe("done");
    expect(repoFiles()["vault/_brain/memory/late.md"]).toBe("late");
    expect(Object.keys(repoFiles()).some((p) => p.startsWith("vault/Memory/"))).toBe(false);
  });

  it("3. cancel after a commit whose job was never saved: every planned move goes back", async () => {
    seedGithub({ "Memory/a.md": "a", "Memory/b.md": "b", "Agents/cos/s.md": "s" });
    await planLayoutMove(deps(), { to: BRAIN });
    // The job starts, the first batch lands on GitHub, then the step is killed
    // before it saved its cursor.
    const raw = JSON.parse((await (jobKv as KVStore).get(LAYOUT_JOB_KEY))!) as LayoutMoveJob;
    raw.phase = "move";
    await (jobKv as KVStore).set(LAYOUT_JOB_KEY, JSON.stringify(raw));
    await deps().commitMoveSet(
      [
        { from: "Memory/a.md", to: "_brain/memory/a.md" },
        { from: "Memory/b.md", to: "_brain/memory/b.md" },
      ],
      "landed"
    );
    expect((await readLayoutMoveJob(jobKv as KVStore))!.cursor).toBe(0);
    const back = await cancelLayoutMove(deps());
    expect(back!.kind).toBe("cancel");
    await runToEnd(back!);
    const files = repoFiles();
    expect(files["vault/Memory/a.md"]).toBe("a");
    expect(files["vault/Agents/cos/s.md"]).toBe("s");
    expect(Object.keys(files).some((p) => p.startsWith("vault/_brain/"))).toBe(false);
    expect(layout).toEqual(DEFAULT_LAYOUT);
  });

  it("6. a zone that would contain a reserved folder: start refused until confirmed", async () => {
    storage = "kv";
    await backends.kv.write("Memory/a.md", "a");
    exposures = [
      {
        kind: "client",
        id: "c1",
        name: "Reader",
        field: "vaultRead",
        folder: "System/",
        exposes: "System/memory/",
      },
    ];
    await planLayoutMove(deps(), { to: deriveLayout("System/") });
    await expect(startLayoutMove(deps())).rejects.toMatchObject({ code: "exposures" });
    expect(layout).toEqual(DEFAULT_LAYOUT);
    const job = await startLayoutMove(deps(), { confirmExposures: true });
    expect((await runToEnd(job)).phase).toBe("done");
  });

  it("8. chained or swapped moves are refused", async () => {
    await expect(
      planLayoutMove(deps(), {
        to: { ...DEFAULT_LAYOUT, memoryDir: "Agents/", agentsDir: "Bots/" },
      })
    ).rejects.toThrow(/overlap/);
  });

  it("8. start refuses a plan whose folders changed since, and runs under the lock", async () => {
    storage = "kv";
    await backends.kv.write("Memory/a.md", "a");
    await planLayoutMove(deps(), { to: BRAIN });
    await (jobKv as KVStore).set("vlayout:lock", "someone");
    await expect(startLayoutMove(deps())).rejects.toMatchObject({ code: "busy" });
    await (jobKv as KVStore).delete("vlayout:lock");
    layout = { ...DEFAULT_LAYOUT, dailyDir: "Journal/" };
    await expect(startLayoutMove(deps())).rejects.toMatchObject({ code: "stale" });
  });

  it("8. a destination taken in another case is a conflict", async () => {
    storage = "kv";
    await backends.kv.write("Memory/a.md", "a");
    await backends.kv.write("_Brain/Memory/a.md", "other");
    const plan = await planLayoutMove(deps(), { to: BRAIN });
    expect(plan.report.conflicts).toHaveLength(1);
  });
});
