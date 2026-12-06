/**
 * Vault spec lot D (RUL-06): Memory → Rules — an instance without rules
 * says so; adding a rule and saving sends the cleaned list; the RUL-05
 * warnings show; the tester names the deciding rule and what each change
 * gets; every field has a label (accessible names, 390 px layout with
 * wrapping rows). The profile editor's block (Profiles → Accounts & data)
 * stages its rules and the RUL-09 checkbox into the profile's draft.
 */
/// <reference lib="dom" />
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { VaultRulesSection } from "@/../app/config/tabs/memory-rules";
import { NotesBlock, VaultRulesBlock } from "@/../app/config/tabs/profile-editor/scope";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function state(over: Record<string, unknown> = {}) {
  return { ok: true, rules: [], updatedAt: null, warnings: [], ...over };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Memory → Rules", () => {
  it("no rule at first; adds one, saves the cleaned list, shows the warnings", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
        calls.push({ method: init?.method ?? "GET", body });
        if (body?.rules) {
          return json(
            state({
              rules: body.rules,
              warnings: ['Rule 1 ("**", read-only) also covers the memory folder (Memory/).'],
            })
          );
        }
        return json(state());
      })
    );
    render(<VaultRulesSection />);
    await waitFor(() => expect(screen.getByText(/No rule: AI clients write/)).toBeInTheDocument());
    expect(screen.getByTestId("memory-rules-save")).toBeDisabled();
    fireEvent.click(screen.getByTestId("vault-rule-add"));
    const row = screen.getByTestId("vault-rule-row");
    fireEvent.change(within(row).getByLabelText("Rule 1: notes matching"), {
      target: { value: "  ** " },
    });
    expect(within(row).getByLabelText("are")).toHaveValue("read-only");
    expect(
      within(row).getByLabelText("Note shown to the AI client when refused (optional)")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("memory-rules-save"));
    await waitFor(() =>
      expect(screen.getByTestId("memory-rules-warnings")).toHaveTextContent(/memory folder/)
    );
    expect(calls.at(-1)).toEqual({
      method: "POST",
      body: { rules: [{ match: "**", mode: "read-only" }] },
    });
    expect(screen.getByRole("status")).toHaveTextContent(/Rules saved/);
  });

  it("the server's refusal of a pattern is shown", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? json({ ok: false, error: "invalid", message: "Rule 1: invalid pattern", index: 1 }, 400)
          : json(state())
      )
    );
    render(<VaultRulesSection />);
    await waitFor(() => screen.getByTestId("vault-rule-add"));
    fireEvent.click(screen.getByTestId("vault-rule-add"));
    fireEvent.change(screen.getByLabelText("Rule 1: notes matching"), {
      target: { value: "../x" },
    });
    fireEvent.click(screen.getByTestId("memory-rules-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Rule 1: invalid pattern");
  });

  it("the tester names the deciding rule and what each change gets", async () => {
    const calls: Array<Record<string, unknown> | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
        calls.push(body);
        if (body?.action === "test") {
          return json({
            ok: true,
            result: {
              path: "Sources/a.md",
              before: null,
              mode: "create-only",
              rule: { level: "instance", index: 1, match: "Sources/**", mode: "create-only" },
              operations: {
                create: "allowed",
                rewrite: "refused",
                append: "refused",
                delete: "refused",
                move: "refused",
              },
            },
          });
        }
        return json(state({ rules: [{ match: "Sources/**", mode: "create-only" }] }));
      })
    );
    render(<VaultRulesSection />);
    const tester = await screen.findByTestId("vault-rules-tester");
    fireEvent.change(within(tester).getByLabelText("Test a path"), {
      target: { value: "Sources/a.md" },
    });
    fireEvent.click(within(tester).getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(screen.getByTestId("vault-rules-test-decision")).toHaveTextContent(
        /Rule 1 of the instance \(“Sources\/\*\*”, Create only\) decides\./
      )
    );
    expect(within(tester).getByText("Create a new note").nextSibling).toHaveTextContent("Allowed");
    expect(within(tester).getByText("Rewrite it").nextSibling).toHaveTextContent("Refused");
    expect(calls.at(-1)).toEqual({
      action: "test",
      path: "Sources/a.md",
      rules: [{ match: "Sources/**", mode: "create-only" }],
    });
  });
});

describe("Profiles → Accounts & data", () => {
  it("the profile's rules go to the draft (cleaned; none ⇒ null), tested as that profile", async () => {
    const patches: unknown[] = [];
    const calls: Array<Record<string, unknown> | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null);
        return json({ ok: false, message: "nope" }, 400);
      })
    );
    render(
      <VaultRulesBlock profileId="captain" vaultRules={null} onPatch={(p) => patches.push(p)} />
    );
    fireEvent.click(screen.getByTestId("vault-rule-add"));
    fireEvent.change(screen.getByLabelText("Rule 1: notes matching"), {
      target: { value: "Captain/rules.md " },
    });
    expect(patches.at(-1)).toEqual({
      vaultRules: [{ match: "Captain/rules.md", mode: "read-only" }],
    });
    // The typed value keeps its trailing space while editing.
    expect(screen.getByLabelText("Rule 1: notes matching")).toHaveValue("Captain/rules.md ");
    fireEvent.change(screen.getByLabelText("Test a path"), {
      target: { value: "Captain/rules.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await screen.findByRole("alert");
    expect(calls.at(-1)).toEqual({
      action: "test",
      path: "Captain/rules.md",
      profileId: "captain",
      profileRules: [{ match: "Captain/rules.md", mode: "read-only" }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove rule 1" }));
    expect(patches.at(-1)).toEqual({ vaultRules: null });
  });

  it("security review (lot D): a pattern that matches only one exact name is flagged while typing", () => {
    render(<VaultRulesBlock profileId="captain" vaultRules={null} onPatch={() => undefined} />);
    fireEvent.click(screen.getByTestId("vault-rule-add"));
    const input = screen.getByLabelText("Rule 1: notes matching");
    fireEvent.change(input, { target: { value: "Captain" } });
    expect(screen.getByTestId("vault-rule-shape")).toHaveTextContent(
      /"Captain" matches only a note named exactly "Captain".*write "Captain\/"/
    );
    fireEvent.change(input, { target: { value: "X/rules" } });
    expect(screen.getByTestId("vault-rule-shape")).toHaveTextContent(/not "X\/rules\.md"/);
    fireEvent.change(input, { target: { value: "Captain/" } });
    expect(screen.queryByTestId("vault-rule-shape")).toBeNull();
  });

  it("RUL-09: an Asks first profile offers 'Hide its work folder from other clients' (off by default)", () => {
    const patches: unknown[] = [];
    render(
      <NotesBlock
        mode="assist"
        vaultRead={null}
        vaultWrite={["Captain/"]}
        onPatch={(p) => patches.push(p)}
      />
    );
    const box = screen.getByLabelText("Hide its work folder from other clients");
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(patches.at(-1)).toEqual({ hideWorkFolder: true });
    cleanup();
    render(<NotesBlock mode="full" vaultRead={null} vaultWrite={null} onPatch={() => undefined} />);
    expect(screen.queryByLabelText("Hide its work folder from other clients")).toBeNull();
  });
});
