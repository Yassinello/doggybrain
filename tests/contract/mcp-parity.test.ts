/**
 * PAR-01 (docs/specs/mcp-first-cdc.md §7) — every screen of the dashboard
 * has a row in docs/MCP-PARITY.md: its MCP tool and its family, with a
 * written reason for each C (dashboard only).
 *
 * The tabs come from the sidebar's own source (app/sidebar.tsx, a client
 * component: read as text) and the Settings sections from
 * app/config/tab-aliases.ts. A new tab or section without a row fails here.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SETTINGS_SECTIONS } from "../../app/config/tab-aliases";

const ROOT = resolve(__dirname, "../..");
const sidebar = readFileSync(resolve(ROOT, "app/sidebar.tsx"), "utf8");
const parity = readFileSync(resolve(ROOT, "docs/MCP-PARITY.md"), "utf8");

const sidebarTabs = [
  ...new Set([...sidebar.matchAll(/\btab:\s*"([a-z0-9-]+)"/g)].map((m) => m[1]!)),
];

interface Row {
  screen: string;
  tool: string;
  family: string;
  reason: string;
}

const rows: Row[] = parity
  .split("\n")
  .filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l))
  .map((l) =>
    l
      .slice(1, l.lastIndexOf("|"))
      .split("|")
      .map((c) => c.trim())
  )
  .filter((cells) => cells.length === 5 && cells[0] !== "Screen")
  .map(([screen, , tool, family, reason]) => ({
    screen: screen!,
    tool: tool!,
    family: family!,
    reason: reason!,
  }));

function rowsFor(id: string): Row[] {
  return rows.filter((r) => r.screen.split(/\s/)[0] === `\`${id}\``);
}

describe("PAR-01 — dashboard ↔ MCP parity table", () => {
  it("reads the sidebar's tabs and the Settings sections", () => {
    expect(sidebarTabs.length).toBeGreaterThanOrEqual(8);
    expect(sidebarTabs).toContain("overview");
    expect(sidebarTabs).toContain("settings");
    expect(SETTINGS_SECTIONS.length).toBeGreaterThan(0);
    expect(rows.length).toBeGreaterThan(0);
  });

  it.each(sidebarTabs)("sidebar tab %s has a row", (tab) => {
    expect(
      rowsFor(tab).length,
      `docs/MCP-PARITY.md has no row for the tab "${tab}"`
    ).toBeGreaterThan(0);
  });

  it.each([...SETTINGS_SECTIONS])("Settings section %s has a row", (section) => {
    expect(
      rowsFor(`settings/${section}`).length,
      `docs/MCP-PARITY.md has no row for the Settings section "${section}"`
    ).toBeGreaterThan(0);
  });

  it("every row names a family, and every C row says why", () => {
    for (const r of rows) {
      expect(r.family, `${r.screen}: family`).toMatch(/^(A|B1|B2|C)\b/);
      const families: string[] = r.family.match(/\b(A|B1|B2|C)\b/g) ?? [];
      if (families.includes("C")) {
        expect(r.reason.length, `${r.screen}: a C row needs its reason`).toBeGreaterThan(20);
      }
      if (!families.includes("C") || families.length > 1) {
        expect(r.tool, `${r.screen}: a non-C row names its tool`).toMatch(/`[a-z_]+/);
      }
    }
  });

  it("every tool named in the table exists in a connector manifest", () => {
    const manifests = ["house", "context", "vault", "skills", "memory"].map((c) =>
      readFileSync(resolve(ROOT, `src/connectors/${c}/manifest.ts`), "utf8")
    );
    const declared = new Set(
      manifests.flatMap((src) => [...src.matchAll(/name:\s*"([a-z_]+)"/g)].map((m) => m[1]!))
    );
    for (const r of rows) {
      for (const m of r.tool.matchAll(/`([a-z]+_[a-z_]+)(?=[` ])/g)) {
        const name = m[1]!;
        if (name.endsWith("_")) continue; // a family such as `vault_*`
        expect(declared.has(name), `${r.screen}: unknown tool ${name}`).toBe(true);
      }
    }
  });
});
