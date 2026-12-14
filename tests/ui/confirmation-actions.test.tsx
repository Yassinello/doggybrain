/**
 * @vitest-environment jsdom
 */
/**
 * MCP-01 path 2 — the batch view of `/approve/cfm_<id>`: every item in full
 * as plain text, one box per item (all checked), one gesture; an unchecked
 * item is not sent; the digest the page showed is sent with the decision.
 */
import "../components/setup";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConfirmationActions } from "../../app/approve/[id]/confirmation-actions";

const ID = `cfm_${"a".repeat(32)}`;
let calls: { url: string; body: Record<string, unknown> }[] = [];

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          status: "confirmed",
          results: [
            { title: 'New skill "alpha"', message: "Created (version 1). To undo: skill_delete" },
          ],
        }),
      } as unknown as Response;
    })
  );
});

function renderIt() {
  render(
    <ConfirmationActions
      id={ID}
      sig={"b".repeat(64)}
      tenant={null}
      digest={"c".repeat(64)}
      hoursLeft={24}
      items={[
        { title: 'New skill "alpha"', text: "---\nname: alpha\n---\n<b>Steps</b> of alpha​." },
        { title: 'New skill "beta"', text: "Steps of beta." },
        { title: 'New skill "gamma"', text: "Steps of gamma." },
      ]}
    />
  );
}

describe("MCP-01 — confirmation link page", () => {
  it("shows every item in full as plain text; one unchecked ⇒ only the others are sent", async () => {
    renderIt();
    const list = screen.getByRole("list", { name: "Items to confirm" });
    const items = within(list).getAllByTestId("confirmation-item");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("<b>Steps</b> of alpha");
    expect(items[0]!.querySelector("b")).toBeNull();
    // The invisible character is made visible.
    expect(items[0]!.querySelector("mark")).not.toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Apply item 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve the 2 checked items" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      url: `/api/approvals/${ID}`,
      body: {
        decision: "confirm",
        sig: "b".repeat(64),
        tenant: null,
        digest: "c".repeat(64),
        selected: [0, 2],
      },
    });
    expect(await screen.findByRole("status")).toHaveTextContent("To undo: skill_delete");
  });

  it("decline sends nothing to apply", async () => {
    renderIt();
    fireEvent.click(screen.getByRole("button", { name: "Decline all" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body.decision).toBe("decline");
  });
});
