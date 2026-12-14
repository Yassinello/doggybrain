/**
 * Lot M2 (PRM-06): About you → Permanent rules — an instance without rules
 * says so; a rule shows its scope, author, how it was confirmed and the
 * source the client claimed (hidden characters made visible); adding sends
 * the text and scope; turning off, applying to every client and removing
 * send one request each; a refusal is shown as the server worded it.
 */
/// <reference lib="dom" />
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { PermanentRulesSection } from "@/../app/config/tabs/permanent-rules";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const LIMITS = { maxChars: 200, maxActive: 10, blockChars: 1200 };
const PROFILES = [
  { id: "default", name: "Default" },
  { id: "writer", name: "Writer" },
];

function state(rules: unknown[] = []) {
  return { ok: true, rules, profiles: PROFILES, limits: LIMITS };
}

const RULE = {
  id: "rul_0123456789ab",
  text: "Never use the em dash\u200b character.",
  scope: { profiles: ["writer"] },
  active: true,
  author: { label: "Claude Desktop" },
  source: "the owner said so in the chat",
  confirmedVia: "client",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

type Call = { url: string; method: string; body: Record<string, unknown> | null };

function stub(handler: (c: Call) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const c: Call = {
        url,
        method: init?.method ?? "GET",
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
      };
      calls.push(c);
      return handler(c);
    })
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("About you → Permanent rules", () => {
  it("no rule at first; adds one with its scope", async () => {
    const calls = stub((c) =>
      c.method === "POST"
        ? json(state([{ ...RULE, text: c.body!.text, scope: c.body!.scope, source: undefined }]))
        : json(state())
    );
    render(<PermanentRulesSection />);
    await waitFor(() => expect(screen.getByText("No permanent rules yet.")).toBeInTheDocument());
    const add = screen.getByRole("button", { name: "Add rule" });
    expect(add).toBeDisabled();
    fireEvent.change(screen.getByLabelText("New rule"), {
      target: { value: "Answer in French." },
    });
    fireEvent.click(screen.getByLabelText("Some profiles"));
    expect(screen.getByLabelText("Default")).toBeChecked();
    fireEvent.click(screen.getByLabelText("Writer"));
    fireEvent.click(screen.getByLabelText("Default"));
    fireEvent.click(add);
    await waitFor(() => expect(screen.getAllByTestId("permanent-rule")).toHaveLength(1));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/api/admin/rules");
    expect(post.body).toEqual({ text: "Answer in French.", scope: { profiles: ["writer"] } });
    expect(screen.getByRole("status")).toHaveTextContent(/Rule added/);
    expect(screen.getByLabelText("New rule")).toHaveValue("");
  });

  it("shows who wrote a rule, how it was confirmed and the claimed source; acts in one click", async () => {
    let rules: (typeof RULE & Record<string, unknown>)[] = [RULE];
    const calls = stub((c) => {
      if (c.method === "PATCH") rules = rules.map((r) => ({ ...r, ...c.body }));
      if (c.method === "DELETE") rules = [];
      return json(state(rules));
    });
    render(<PermanentRulesSection />);
    const item = await screen.findByTestId("permanent-rule");
    expect(item).toHaveTextContent("Profile: Writer");
    expect(item).toHaveTextContent("Claude Desktop");
    expect(item).toHaveTextContent("confirmed by you in the AI client");
    expect(item).toHaveTextContent("the owner said so in the chat");
    // The zero-width space is made visible, not passed through silently.
    expect(item.textContent).not.toContain("em dash\u200b character");

    fireEvent.click(within(item).getByRole("button", { name: "Apply to every client" }));
    await waitFor(() =>
      expect(screen.getByTestId("permanent-rule")).toHaveTextContent("Every AI client")
    );
    fireEvent.click(
      within(screen.getByTestId("permanent-rule")).getByRole("button", { name: "Turn off" })
    );
    await waitFor(() =>
      expect(
        within(screen.getByTestId("permanent-rule")).getByRole("button", { name: "Turn on" })
      ).toBeInTheDocument()
    );
    fireEvent.click(
      within(screen.getByTestId("permanent-rule")).getByRole("button", { name: "Remove" })
    );
    await waitFor(() => expect(screen.getByText("No permanent rules yet.")).toBeInTheDocument());

    expect(calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.url, c.body])).toEqual([
      ["PATCH", "/api/admin/rules", { id: RULE.id, scope: "all" }],
      ["PATCH", "/api/admin/rules", { id: RULE.id, active: false }],
      ["DELETE", `/api/admin/rules?id=${RULE.id}`, null],
    ]);
  });

  it("shows a refusal as the server worded it", async () => {
    stub((c) =>
      c.method === "POST"
        ? json(
            {
              ok: false,
              error: "over_budget",
              message: "Refused: 10 rules are already active. Nothing was saved.",
            },
            400
          )
        : json(state())
    );
    render(<PermanentRulesSection />);
    fireEvent.change(await screen.findByLabelText("New rule"), {
      target: { value: "One more rule." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/10 rules are already active/);
    expect(screen.getByLabelText("New rule")).toHaveValue("One more rule.");
  });

  it("lot M2 review (finding 7): a damaged list is said, and repaired only on the owner's click", async () => {
    let damaged = true;
    const calls = stub((c) => {
      if (c.method === "POST" && c.body?.repair === true) damaged = false;
      return json({
        ...state([{ ...RULE, scope: "all", source: undefined }]),
        ...(damaged ? { damaged: true, warning: "permanent rules could not be read" } : {}),
      });
    });
    render(<PermanentRulesSection />);
    const box = await screen.findByTestId("permanent-rules-damaged");
    expect(box).toHaveTextContent(/could not be read/);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    fireEvent.click(within(box).getByRole("button", { name: "Repair the list" }));
    await waitFor(() => expect(screen.queryByTestId("permanent-rules-damaged")).toBeNull());
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ repair: true });
  });
});
