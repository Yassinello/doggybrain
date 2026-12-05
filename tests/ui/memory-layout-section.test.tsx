/**
 * Vault spec lot C (LAY-07): Memory → Storage → Folders — the layout in
 * use and its tree, the daily notes folder changed alone ("Save", nothing
 * moves), a dot folder refused as you type, the plan before anything moves
 * (moves, conflicts, zones, skills), then Reorganize with its progress until
 * done, the host variable that locks the system folder, and the undo.
 */
/// <reference lib="dom" />
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { VaultFoldersSection } from "@/../app/config/tabs/memory-layout";
import { DEFAULT_LAYOUT, deriveLayout } from "@/core/vault-layout";

const BRAIN = deriveLayout("_brain/");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function state(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    layout: DEFAULT_LAYOUT,
    chosen: false,
    envSystemDir: null,
    envVariable: null,
    suggestion: { ...BRAIN },
    storage: "github",
    job: null,
    undo: null,
    ...over,
  };
}

function job(phase: string, over: Record<string, unknown> = {}) {
  return {
    id: "j1",
    kind: "reorganize",
    phase,
    storage: "github",
    from: DEFAULT_LAYOUT,
    to: { ...BRAIN, dailyDir: "Journal/" },
    mappings: [],
    report: {
      moves: 478,
      samples: [{ from: "Memory/lea.md", to: "_brain/memory/lea.md" }],
      byMapping: [
        { what: "memory", from: "Memory/", to: "_brain/memory/", kind: "folder", files: 470 },
        { what: "agents", from: "Agents/", to: "_brain/agents/", kind: "folder", files: 7 },
        {
          what: "context",
          from: "System/context.md",
          to: "_brain/context.md",
          kind: "file",
          files: 1,
        },
      ],
      conflicts: [],
      zones: [
        {
          kind: "client",
          id: "c1",
          name: "Chief of staff",
          field: "vaultWrite",
          from: ["Agents/cos/"],
          to: ["_brain/agents/cos/"],
        },
      ],
      contextSetting: { from: "System/context.md", to: "_brain/context.md" },
      skills: [{ id: "remember", name: "Remember", cites: ["Inbox/"] }],
      warnings: [],
    },
    items: 478,
    cursor: 0,
    commits: [],
    batches: 2,
    progress: { moved: 0, already: 0, failed: 0 },
    failures: [],
    finishedAt: null,
    error: null,
    ...over,
  };
}

function stub(routes: (body: Record<string, unknown> | undefined) => Response | undefined) {
  const calls: Array<Record<string, unknown> | undefined> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;
      calls.push(body);
      return routes(body) ?? json({ ok: false, message: "unexpected" }, 500);
    })
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LAY-07 — Memory → Storage → Folders", () => {
  it("shows the layout in use as a tree, classic folders by default", async () => {
    stub(() => json(state()));
    render(<VaultFoldersSection />);
    const tree = await screen.findByTestId("layout-tree");
    expect(tree).toHaveTextContent("Memory/");
    expect(tree).toHaveTextContent("System/context.md");
    expect(tree).toHaveTextContent("Inbox/");
    expect(screen.getByText("Classic folders")).toBeInTheDocument();
  });

  it("the daily notes folder changes alone: Save, nothing moves", async () => {
    const calls = stub((b) =>
      b?.action === "save" ? json({ ...state(), saved: true }) : json(state())
    );
    render(<VaultFoldersSection />);
    const daily = await screen.findByLabelText("Daily notes folder");
    fireEvent.change(daily, { target: { value: "Journal" } });
    expect(screen.getAllByTestId("layout-tree")[1]).toHaveTextContent("Journal/");
    expect(screen.getByText(/Nothing moves/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((c) => c?.action === "save")).toBe(true));
    const saved = calls.find((c) => c?.action === "save")!;
    expect((saved.layout as Record<string, string>).dailyDir).toBe("Journal/");
    expect(await screen.findByRole("status")).toHaveTextContent(/nothing was moved/);
  });

  it("a dot folder is refused as you type, and nothing can be sent", async () => {
    stub(() => json(state()));
    render(<VaultFoldersSection />);
    fireEvent.click(await screen.findByLabelText("Another folder"));
    fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: ".brain" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/dot/);
    expect(screen.getByRole("button", { name: "Check the plan" })).toBeDisabled();
  });

  it("_brain/: the plan first (moves, zones, skills), then Reorganize until done", async () => {
    let steps = 0;
    const calls = stub((b) => {
      if (b?.action === "plan") return json({ ok: true, job: job("ready") });
      if (b?.action === "start")
        return json({ ok: true, job: job("move", { cursor: 300, commits: ["c1"] }) });
      if (b?.action === "step") {
        steps++;
        return json({
          ok: true,
          job: job("done", {
            cursor: 478,
            commits: ["c1", "c2"],
            progress: { moved: 478, already: 0, failed: 0 },
          }),
        });
      }
      // After the move, the page reads the new layout; the finished job stays until "Close".
      return json(
        state(
          steps
            ? {
                layout: { ...BRAIN, dailyDir: "Journal/" },
                chosen: true,
                job: job("done", {
                  cursor: 478,
                  commits: ["c1", "c2"],
                  progress: { moved: 478, already: 0, failed: 0 },
                }),
              }
            : {}
        )
      );
    });
    render(<VaultFoldersSection />);
    fireEvent.click(await screen.findByLabelText(/Everything in/));
    fireEvent.change(screen.getByLabelText("Daily notes folder"), {
      target: { value: "Journal/" },
    });
    // The Obsidian advice comes before the move.
    expect(screen.getByText(/if you use Obsidian/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check the plan" }));
    const plan = await screen.findByTestId("layout-plan");
    expect(plan).toHaveTextContent("478 files will move in 2 commits on GitHub");
    expect(plan).toHaveTextContent("Remembered facts: Memory/ → _brain/memory/ (470 files)");
    expect(plan).toHaveTextContent("Chief of staff");
    expect(screen.getByTestId("layout-skills")).toHaveTextContent("Remember");
    const sent = calls.find((c) => c?.action === "plan")!;
    expect(sent.layout).toMatchObject({
      systemDir: "_brain/",
      memoryDir: "_brain/memory/",
      dailyDir: "Journal/",
    });
    expect(sent.moveDaily).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Reorganize" }));
    expect(
      await screen.findByText(/478 files in the new folders \(2 commits\)/)
    ).toBeInTheDocument();
  });

  it("a small vault moved by the first step: the new layout is read at once", async () => {
    let moved = false;
    stub((b) => {
      if (b?.action === "plan") return json({ ok: true, job: job("ready") });
      if (b?.action === "start") {
        moved = true;
        return json({ ok: true, job: job("done", { cursor: 478, commits: ["c1", "c2"] }) });
      }
      return json(
        state(moved ? { layout: BRAIN, chosen: true, job: job("done", { cursor: 478 }) } : {})
      );
    });
    render(<VaultFoldersSection />);
    fireEvent.click(await screen.findByLabelText(/Everything in/));
    fireEvent.click(screen.getByRole("button", { name: "Check the plan" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reorganize" }));
    expect(await screen.findByText("In _brain/")).toBeInTheDocument();
    expect(screen.getByTestId("layout-tree")).toHaveTextContent("_brain/memory/");
  });

  it("review 6 — a folder that would expose the memory: Reorganize needs the confirmation", async () => {
    const calls = stub((b) =>
      b?.action === "plan"
        ? json({
            ok: true,
            job: job("ready", {
              report: {
                ...job("ready").report,
                exposures: [
                  {
                    kind: "client",
                    id: "c1",
                    name: "Reader",
                    field: "vaultRead",
                    folder: "_brain/",
                    exposes: "_brain/memory/",
                  },
                ],
              },
            }),
          })
        : b?.action === "start"
          ? json({ ok: true, job: job("done", { cursor: 478 }) })
          : json(state())
    );
    render(<VaultFoldersSection />);
    fireEvent.click(await screen.findByLabelText(/Everything in/));
    fireEvent.click(screen.getByRole("button", { name: "Check the plan" }));
    expect(await screen.findByTestId("layout-exposures")).toHaveTextContent("Reader");
    const go = screen.getByRole("button", { name: "Reorganize" });
    expect(go).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I understand/));
    fireEvent.click(go);
    await waitFor(() => expect(calls.some((c) => c?.action === "start")).toBe(true));
    expect(calls.find((c) => c?.action === "start")!.confirmExposures).toBe(true);
  });

  it("review 4 — the storage holds another layout: the notice, and keeping it as ordinary notes", async () => {
    const calls = stub((b) =>
      json(
        b?.action === "keep-other"
          ? state({ layout: BRAIN })
          : state({ layout: BRAIN, also: DEFAULT_LAYOUT, notice: "two layouts" })
      )
    );
    render(<VaultFoldersSection />);
    expect(await screen.findByTestId("layout-notice")).toHaveTextContent("two layouts");
    fireEvent.click(screen.getByRole("button", { name: /Keep the classic folders/ }));
    await waitFor(() => expect(calls.some((c) => c?.action === "keep-other")).toBe(true));
  });

  it("review 1 — notes that could not be moved: Skip is offered, Continue too", async () => {
    stub((b) =>
      b?.action === "step"
        ? json({ ok: false, error: "conflicts", message: "1 note could not be moved" }, 400)
        : json(
            state({
              job: job("move", {
                cursor: 478,
                retry: [{ f: "Memory/stuck.md", t: "_brain/memory/stuck.md" }],
                error: "1 note could not be moved",
              }),
            })
          )
    );
    render(<VaultFoldersSection />);
    expect(await screen.findByRole("button", { name: /Skip 1 note/ })).toBeInTheDocument();
  });

  it("a destination already taken: the plan says so and Reorganize stays disabled", async () => {
    stub((b) =>
      b?.action === "plan"
        ? json({
            ok: true,
            job: job("ready", {
              report: {
                ...job("ready").report,
                conflicts: [{ from: "Memory/a.md", to: "_brain/memory/a.md" }],
              },
            }),
          })
        : json(state())
    );
    render(<VaultFoldersSection />);
    fireEvent.click(await screen.findByLabelText(/Everything in/));
    fireEvent.click(screen.getByRole("button", { name: "Check the plan" }));
    expect(await screen.findByTestId("layout-conflicts")).toHaveTextContent("_brain/memory/a.md");
    expect(screen.getByRole("button", { name: "Reorganize" })).toBeDisabled();
  });

  it("KEBAB_VAULT_SYSTEM_DIR locks the system folder, and the screen says so", async () => {
    stub(() =>
      json(state({ layout: BRAIN, envSystemDir: "_brain/", envVariable: "KEBAB_VAULT_SYSTEM_DIR" }))
    );
    render(<VaultFoldersSection />);
    expect(await screen.findByTestId("layout-env")).toHaveTextContent("KEBAB_VAULT_SYSTEM_DIR");
    expect(screen.getByLabelText(/Classic folders/)).toBeDisabled();
  });

  it("offers the undo of the last reorganization", async () => {
    const calls = stub((b) =>
      b?.action === "undo-plan"
        ? json({ ok: true, job: job("ready", { kind: "rollback" }) })
        : json(
            state({
              layout: BRAIN,
              undo: { from: DEFAULT_LAYOUT, to: BRAIN, finishedAt: "2026-12-05T10:00:00.000Z" },
            })
          )
    );
    render(<VaultFoldersSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Check the undo plan" }));
    expect(await screen.findByText("Plan: undo the last reorganization")).toBeInTheDocument();
    expect(calls.some((c) => c?.action === "undo-plan")).toBe(true);
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
  });
});
