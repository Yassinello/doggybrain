/**
 * Vault spec lot D (RUL-01, RUL-02) — contract: every tool that writes the
 * vault declares the paths it writes (`vaultTargets`, used by the transport
 * for `approval` rules), and has a refusal case by a vault rule in
 * src/connectors/vault/lib/__tests__/vault-lot-d.test.ts (a test titled
 * "RUL-01 refusal: <tool>"). A new vault-writing tool fails here until it
 * has both.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectorManifest, ToolDefinition } from "@/core/types";

/** The tools that write notes of the vault (through the scoped wrapper). */
const VAULT_WRITE_TOOLS = [
  "vault_write",
  "vault_append",
  "vault_move",
  "vault_delete",
  "save_article",
  "vault_batch_write",
  "memory_remember",
  "memory_forget",
  "my_context_update",
].sort();

/**
 * Destructive tools of the brain packs that write no vault note, and why.
 * (Skills live in the instance's store, not in the vault.)
 */
const NOT_VAULT_WRITES: Record<string, string> = {
  skill_propose: "proposes a skill (KV), writes no note",
  vault_rules_propose:
    "changes the vault path rules (KV) once the owner confirmed, writes no note",
  skill_template_install: "installs a skill (KV), writes no note",
  skill_save: "saves a skill (KV) once the owner confirmed, writes no note",
  skill_delete: "moves a skill to the KV trash once the owner confirmed, writes no note",
  rule_add: "adds a permanent rule (KV) once the owner confirmed, writes no note",
  rule_remove: "removes a permanent rule (KV) once the owner confirmed, writes no note",
  rule_update: "changes a permanent rule (KV) once the owner confirmed, writes no note",
  skill_restore: "restores a skill version (KV) once the owner confirmed, writes no note",
  brain_proposals_decide:
    "decides brain proposals once the owner confirmed (the proposal path writes), writes no note itself",
  // Lot M3 (AUD-04): Doggybrain itself writes the report, server side, at a
  // path the client does not choose (<systemDir>audits/YYYY-MM-DD.md, a
  // system folder hidden from every client); its proposals go through M1.
  audit_propose:
    "Doggybrain writes the usage audit report itself (fixed system path, not the caller's scoped vault); its proposals are confirmed (M1)",
};

/** Packs whose destructive tools may write the vault. */
const BRAIN_PACKS = new Set(["vault", "memory", "context"]);

let tools: (ToolDefinition & { pack: string })[] = [];

beforeAll(async () => {
  const { ALL_CONNECTOR_LOADERS } = await import("@/core/registry");
  const manifests: ConnectorManifest[] = await Promise.all(
    ALL_CONNECTOR_LOADERS.map((e) => e.loader())
  );
  tools = manifests.flatMap((m) => m.tools.map((t) => ({ ...t, pack: m.id })));
}, 60_000);

describe("RUL-01 / RUL-02 — vault-writing tools (contract)", () => {
  it("the destructive tools of the brain packs are the vault-writing tools, or listed with a reason", () => {
    const found = tools
      .filter((t) => t.destructive && BRAIN_PACKS.has(t.pack) && !(t.name in NOT_VAULT_WRITES))
      .map((t) => t.name)
      .sort();
    expect(found).toEqual(VAULT_WRITE_TOOLS);
  });

  it("every vault-writing tool declares vaultTargets, and only they do", () => {
    const declared = tools
      .filter((t) => typeof t.vaultTargets === "function")
      .map((t) => t.name)
      .sort();
    expect(declared).toEqual(VAULT_WRITE_TOOLS);
  });

  it("any file_* tool writes through the vault and declares its targets (none today)", () => {
    for (const t of tools.filter((t) => t.name.startsWith("file_"))) {
      expect(t.vaultTargets, t.name).toBeTypeOf("function");
    }
  });

  it("vaultTargets is pure: the same arguments give the same paths, without I/O", () => {
    const ctx = { memoryDir: "Memory/", articlesDir: "Veille/", contextPath: "System/context.md" };
    const args: Record<string, Record<string, unknown>> = {
      vault_write: { path: "Projects/plan", content: "x" },
      vault_append: { path: "Journal/day", content: "x" },
      vault_move: { from: "a.md", to: "b/a.md" },
      vault_delete: { path: "a.md" },
      save_article: { url: "https://x.test" },
      vault_batch_write: {
        ops: [
          { op: "write", path: "a", content: "x" },
          { op: "move", from: "b.md", to: "c.md" },
        ],
      },
      memory_remember: { subject: "Maria" },
      memory_forget: { id: "0123abcd" },
      my_context_update: { content: "x" },
    };
    const expected: Record<string, string[]> = {
      vault_write: ["Projects/plan.md"],
      vault_append: ["Journal/day.md", "Journal/day"],
      vault_move: ["a.md", "b/a.md"],
      vault_delete: ["a.md"],
      save_article: ["Veille/"],
      vault_batch_write: ["a.md", "b.md", "c.md"],
      memory_remember: ["Memory/"],
      memory_forget: ["Memory/"],
      my_context_update: ["System/context.md"],
    };
    for (const name of VAULT_WRITE_TOOLS) {
      const t = tools.find((x) => x.name === name)!;
      const a = t.vaultTargets!(args[name]!, ctx);
      expect(a, name).toEqual(expected[name]);
      expect(t.vaultTargets!(args[name]!, ctx), name).toEqual(a);
    }
  });

  it("each vault-writing tool has a refusal case by a vault rule", () => {
    const suite = readFileSync(
      join(process.cwd(), "src/connectors/vault/lib/__tests__/vault-lot-d.test.ts"),
      "utf8"
    );
    for (const name of VAULT_WRITE_TOOLS) {
      expect(suite, name).toContain(`it("RUL-01 refusal: ${name}"`);
    }
  });
});
