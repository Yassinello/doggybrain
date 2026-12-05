/**
 * Vault spec lot A (WRT-01, WRT-06): Memory → Storage → Writes — the two
 * switches as an existing instance has them (each AI client, unread notes
 * protected), saving one, and the warning next to the switch when the
 * GitHub repository is public.
 */
/// <reference lib="dom" />
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { VaultWritesSection } from "@/../app/config/tabs/memory-writes";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function state(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    settings: { commitAuthor: "client", protectUnread: true, updatedAt: null },
    storage: "github",
    public: false,
    warning: null,
    ...over,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Memory → Storage → Writes", () => {
  it("shows the defaults, and saves the token owner as commit author", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ method: init?.method ?? "GET", body });
        if (body?.commitAuthor === "owner") {
          return json(state({ settings: { commitAuthor: "owner", protectUnread: true } }));
        }
        return json(state());
      })
    );
    render(<VaultWritesSection />);
    await waitFor(() => expect(screen.getByTestId("writes-protect-unread")).toBeChecked());
    expect(screen.getByTestId("writes-author-client")).toBeChecked();
    fireEvent.click(screen.getByTestId("writes-author-owner"));
    await waitFor(() => expect(screen.getByTestId("writes-author-owner")).toBeChecked());
    expect(calls.at(-1)).toEqual({ method: "POST", body: { commitAuthor: "owner" } });
  });

  it("warns next to the switch when the repository is public", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json(state({ public: true, warning: "This GitHub repository is public: …" }))
      )
    );
    render(<VaultWritesSection />);
    await waitFor(() =>
      expect(screen.getByTestId("writes-public-warning")).toHaveTextContent(/public/)
    );
  });
});
