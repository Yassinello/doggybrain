/**
 * Vault spec lot C (LAY-06) — a `.dbrain` moved between two instances of
 * different vault layouts: the manifest carries the layout of A, and B puts
 * the memory and agents notes and the profile note in ITS folders (the
 * import report says so); the facts are found again; a profile's work
 * folder follows. Both directions: classic → `_brain/` and back.
 */
import { describe, it, expect, vi } from "vitest";
import { strFromU8, unzipSync } from "fflate";
import { makeMemoryKV } from "@/connectors/vault/lib/__tests__/memory-kv";
import { DEFAULT_LAYOUT, deriveLayout, type VaultLayout } from "@/core/vault-layout";

interface Instance {
  kv: ReturnType<typeof makeMemoryKV>;
  env: Record<string, string>;
  layout: VaultLayout;
}
const makeInstance = (layout: VaultLayout): Instance => ({
  kv: makeMemoryKV({ shared: true }),
  env: {},
  layout,
});
const cur: { i: Instance } = { i: makeInstance(DEFAULT_LAYOUT) };

vi.mock("@/core/kv-store", async (orig) => ({
  ...(await orig<typeof import("@/core/kv-store")>()),
  getKVStore: () => cur.i.kv,
  getTenantKVStore: () => cur.i.kv,
}));
vi.mock("@/core/request-context", async (orig) => ({
  ...(await orig<typeof import("@/core/request-context")>()),
  getContextKVStore: () => cur.i.kv,
  getCurrentTenantId: () => null,
}));
vi.mock("@/core/config-facade", async (orig) => ({
  ...(await orig<typeof import("@/core/config-facade")>()),
  getConfig: (key: string) => cur.i.env[key],
}));
vi.mock("@/core/config", () => ({
  getInstanceConfigAsync: async () => ({
    contextPath: cur.i.layout.contextPath,
    displayName: "Ana",
    vaultLayout: cur.i.layout,
  }),
  saveInstanceConfig: async () => undefined,
}));
vi.mock("@/core/first-run", () => ({
  getBootstrapAuthToken: () => null,
  isClaimer: async () => false,
}));

import { buildBrainExport, DATA_FILES } from "@/core/brain-file";
import {
  applyImportFile,
  inspectFile,
  nextFile,
  startImport,
  stepImport,
  validateManifest,
  type CategoryReport,
} from "@/core/brain-import";
import { createBrainProfile, listBrainProfiles } from "@/core/brain-profiles";
import { getVaultBackend } from "@/connectors/vault/lib/select";
import { loadMemoryNotes } from "@/connectors/memory/lib/store";
import { recallFacts } from "@/connectors/memory/lib/recall";
import { __resetVaultStorageSnapshotForTests } from "@/core/vault-storage";
import { __resetVaultLayoutSnapshotForTests } from "@/core/vault-layout-store";

const BRAIN = deriveLayout("_brain/");

function use(i: Instance) {
  cur.i = i;
  __resetVaultStorageSnapshotForTests();
  __resetVaultLayoutSnapshotForTests();
}

async function seed(layout: VaultLayout): Promise<Instance> {
  const a = makeInstance(layout);
  use(a);
  const vault = getVaultBackend();
  await vault.write(
    `${layout.memoryDir}bakery.md`,
    "# Bakery\n\n## Observations\n- [fact] Opens at 7 #work\n- [fact] Closed on Mondays\n"
  );
  await vault.write(`${layout.agentsDir}cos/state.md`, "state");
  await vault.write(layout.contextPath, "# Me\nI run a bakery.");
  await vault.write("Notes/idea.md", "# Idea");
  await createBrainProfile({ name: "Chief", mode: "assist" });
  return a;
}

async function bring(zip: Uint8Array): Promise<CategoryReport[]> {
  const raw = unzipSync(zip);
  const files: Record<string, string> = {};
  for (const [p, b] of Object.entries(raw)) files[p] = strFromU8(b);
  const manifest = JSON.parse(files["manifest.json"]!) as unknown;
  const m = validateManifest(manifest);
  const reports: CategoryReport[] = [];
  for (const path of Object.keys(m.files)) {
    if (path === DATA_FILES.secrets) continue;
    reports.push(await inspectFile(m, path, files[path]!));
  }
  let job = await startImport(manifest, "keep", { confirmRights: true, confirmStorage: true });
  for (;;) {
    const next = nextFile(job);
    if (!next) break;
    job = await applyImportFile(next, files[next]!, {});
  }
  for (let i = 0; i < 20 && job.phase !== "done"; i++)
    job = (await stepImport({ budgetMs: 5_000 }))!;
  expect(job.phase).toBe("done");
  return reports;
}

describe.each<[string, VaultLayout, VaultLayout]>([
  ["classic → _brain/", DEFAULT_LAYOUT, BRAIN],
  ["_brain/ → classic", BRAIN, DEFAULT_LAYOUT],
])("LAY-06 — .dbrain between two layouts (%s)", (_n, from, to) => {
  it("the notes land in this instance's folders and the facts are found again", async () => {
    await seed(from);
    const zip = await buildBrainExport({ notes: "include" });
    const manifest = JSON.parse(strFromU8(unzipSync(zip)["manifest.json"]!)) as {
      layout: { memoryDir: string; agentsDir: string; contextPath: string };
    };
    expect(manifest.layout).toMatchObject({
      memoryDir: from.memoryDir,
      agentsDir: from.agentsDir,
      contextPath: from.contextPath,
    });

    use(makeInstance(to));
    const reports = await bring(zip);
    const said = reports.filter((r) => r.category === "notes").flatMap((r) => r.notes);
    expect(said.join(" ")).toContain(`${from.memoryDir} → ${to.memoryDir}`);

    const vault = getVaultBackend();
    const paths = (await vault.tree()).map((f) => f.path).sort();
    expect(paths).toEqual(
      [
        `${to.memoryDir}bakery.md`,
        `${to.agentsDir}cos/state.md`,
        to.contextPath,
        "Notes/idea.md",
      ].sort()
    );
    const { notes: memory } = await loadMemoryNotes(vault, to.memoryDir);
    const facts = recallFacts(memory, { query: "bakery opens", k: 5 });
    expect(facts.map((f) => f.fact)).toContain("Opens at 7");
    // The Asks first profile's work folder follows the agents folder.
    const chief = (await listBrainProfiles()).find((p) => p.name === "Chief")!;
    expect(chief.vaultWrite?.[0]?.startsWith(to.agentsDir)).toBe(true);
  });
});
