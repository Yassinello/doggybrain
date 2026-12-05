/**
 * AGT-08 (personal brain spec §7.4, §7.5 rules 6-8) — the vault as one
 * caller may see it.
 *
 * `scopedVaultBackend(inner, scope)` wraps the storage backend handed to the
 * vault tools and to the `vault://` resources. Every method of
 * `VaultBackend` is defined here, the two optional ones included (a test
 * enumerates the interface's keys, so a method added to it without a rule
 * fails the suite):
 *
 *   - `write`, `delete`, `move` (both ends) and each operation of `batch`
 *     (lot B) need the path inside a write
 *     folder (`vaultWrite`) whenever the caller has one, and ALWAYS for an
 *     `assist` device (no folder = no write). An `assist` device can never
 *     write the memory folder or the profile note (rule 7), whatever its
 *     folders;
 *     each of its writes counts against its `vaultWrites` budget and
 *     carries `agent: <device label>` in its frontmatter, with `provenance`
 *     forced to `assistant` — or kept `external` when the note or the new
 *     content says so (rule 6, never downgraded).
 *   - `read`, `list`, `tree`, `search`, `recent`, `stats`, `linkCandidates`,
 *     `dueCandidates` only see the read folders (`vaultRead`, plus the write
 *     folders) when the caller has read folders.
 *   - Rule 8: notes under the agents folder are left out of `tree` (hence the
 *     `vault://` resource listing and the tree scans of `vault_due` and
 *     `vault_backlinks`), `search`, `recent`, `linkCandidates` and
 *     `dueCandidates` for every token whose own folders do not contain them.
 *     `read` by explicit path still works (the tools frame such notes as
 *     untrusted, see src/core/untrusted-content.ts), and so does `list`.
 *
 * Paths are normalised before any comparison (src/core/vault-zones.ts); for
 * a zoned caller the normalised path is the one handed to the storage.
 *
 * Vault spec lot C (LAY-03): the memory and agents folders and the profile
 * note come from the vault layout (`getVaultLayoutState()`, read once per
 * wrapper — one tool call). While the vault is being reorganised, the old
 * AND the new folders are reserved and hidden, and a client write under a
 * folder being moved is refused ("reorganization in progress", §3.3).
 *
 * Unscoped (the backend is returned as is): server code, the dashboard and
 * `my_context` (no MCP caller, or no token — the owner on loopback). A
 * caller without folders that is not `assist` keeps exactly the legacy
 * behaviour, except that other agents' notes leave its listings.
 */
import { VaultNotFoundError } from "@/core/connector-errors";
import { getCallerMeta, type CallerMeta } from "@/core/token-scope";
import type { AccessLevel } from "@/core/access-levels";
import {
  assistBudgetLimit,
  budgetRefusalText,
  consumeBudget,
  consumeBudgetMany,
  readBudgetUsage,
  releaseBudget,
  type BudgetOutcome,
} from "@/core/budgets";
import {
  isAgentsPath,
  isFolderAboveZone,
  isFolderInZone,
  isInZone,
  isMemoryPath,
  isProfileNoteOf,
  isReservedForAssist,
  normalizeZoneFolder,
  normalizeZonePath,
  VaultZonePathError,
  type ZoneLayout,
} from "@/core/vault-zones";
import {
  currentZoneLayouts,
  getVaultLayoutState,
  movingMappingOf,
  VaultReorganizingError,
  zoneLayoutsOf,
  type VaultLayoutState,
} from "@/core/vault-layout-store";
import { decideToolAccess, type AccessGatedTool } from "@/core/tool-access";
import { toolGateContext } from "@/core/tool-gate-context";
import { shouldPropose } from "@/core/tool-rules";
import {
  computeStats,
  type BatchOptions,
  type VaultBackend,
  type VaultBatchOp,
  type VaultBatchOutcome,
} from "./backend";
import { checkBatchShape, resolveAppends, sequentialBatch } from "./batch";
import {
  attachRecentAuthors,
  createWriteGuard,
  VaultBatchOpError,
  vaultWriterOf,
  type VaultWriter,
  type WriteGuardDeps,
} from "./concurrency";
import { noteProvenance, parseNoteFrontmatter, setFrontmatterFields } from "./provenance";
import { getVaultBackend } from "./select";

/** A vault operation refused by the caller's zones. */
export class VaultZoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultZoneError";
  }
}

/** What the wrapper knows about the caller. */
export interface VaultCallerScope {
  access: AccessLevel;
  /** Normalised write folders. `null` = none set. */
  write: readonly string[] | null;
  /** Normalised read folders. `null` = none set (no read restriction). */
  read: readonly string[] | null;
  /** Written into `agent:` by an `assist` device (its label, else its id). */
  agentLabel: string;
  /** Budget key (stable device id). */
  deviceId: string;
  /** `assist` only: today's `vaultWrites` ceiling. */
  vaultWritesLimit: number | null;
  /**
   * B-01 (2026-11 audit): paths the generic write tools may not touch
   * because the brain tool that owns them is not "Always allow" for this
   * caller — `memory`: the memory folder (memory_remember), `profile`: the profile
   * note (my_context_update). The value says why ("approval": the owner
   * approves each change, "blocked": the profile refuses it). Absent for
   * `assist`, which never writes either (rule 7).
   */
  reserved?: { memory?: ReservedReason; profile?: ReservedReason };
  /**
   * Vault spec lot A (WRT-01, WRT-04): who writes — the client whose reads
   * the server remembers and whose name the commits carry. Absent: no
   * concurrency layer, no commit identity (server code, tests of the zones).
   */
  writer?: VaultWriter | null;
}

/** Why a brain path is reserved for a caller (B-01). */
export type ReservedReason = "approval" | "blocked";

/** The brain tools that own a vault path, as the gate sees them (B-01). */
const BRAIN_PATH_OWNERS: Record<
  "memory" | "profile",
  { tool: AccessGatedTool & { name: string }; connectorId: string }
> = {
  memory: {
    tool: { name: "memory_remember", destructive: true, memoryWrite: true, effect: "memory" },
    connectorId: "memory",
  },
  profile: {
    tool: { name: "my_context_update", destructive: true, memoryWrite: true, effect: "memory" },
    connectorId: "context",
  },
};

/**
 * B-01 — whether the caller may write what this brain tool owns directly
 * (null), or why not: the tool proposes or needs approval ("approval"), or
 * the gate refuses it ("blocked").
 */
function brainPathReason(meta: CallerMeta, owner: "memory" | "profile"): ReservedReason | null {
  const { tool, connectorId } = BRAIN_PATH_OWNERS[owner];
  if (shouldPropose(tool.name, meta)) return "approval";
  const decision = decideToolAccess(tool, toolGateContext(meta), connectorId);
  if (!decision.allowed) return "blocked";
  return decision.approval ? "approval" : null;
}

/** Hooks, for tests. */
export interface ScopedVaultDeps {
  /** The vault layout and the reorganisation in progress. Default: the tenant's (fresh). */
  layoutState?: () => Promise<VaultLayoutState>;
  /** The vault path of the profile note. Default: the layout's. */
  contextPath?: () => Promise<string>;
  /** Count one vault write. Default: `consumeBudget` in the root namespace. */
  consumeVaultWrite?: (deviceId: string, limit: number) => Promise<BudgetOutcome>;
  /** Lot A: the store and settings of the concurrency layer. Default: the tenant's. */
  writes?: WriteGuardDeps;
  /**
   * Lot B: today's `vaultWrites` already used (null: unknown), checked before
   * a batch spends one per operation. Default: the budget counters (none
   * when `consumeVaultWrite` is replaced).
   */
  vaultWritesUsed?: (deviceId: string) => Promise<number | null>;
  /**
   * Lot B (security review): count `n` vault writes at once, or none.
   * Default: `consumeBudgetMany` (one compare-and-set); when only
   * `consumeVaultWrite` is replaced, one by one after the `vaultWritesUsed` check.
   */
  consumeVaultWrites?: (deviceId: string, limit: number, n: number) => Promise<BudgetOutcome>;
  /** Lot B: give back `n` vault writes counted for operations that did not happen. */
  releaseVaultWrites?: (deviceId: string, n: number) => Promise<void>;
}

function normalizeFolders(list: readonly string[] | null | undefined): string[] | null {
  if (list === null || list === undefined) return null;
  const out: string[] = [];
  for (const f of list) {
    try {
      out.push(normalizeZoneFolder(f));
    } catch {
      // silent-swallow-ok: a folder that cannot be normalised grants nothing
      // (fail closed: dropping it narrows the zone).
    }
  }
  return out;
}

/**
 * The scope of an MCP caller, or `null` (unscoped) outside an MCP request
 * or for a request without a token.
 */
export function vaultScopeOf(meta: CallerMeta | null | undefined): VaultCallerScope | null {
  if (!meta || !meta.tokenId) return null;
  const deviceId = meta.deviceId ?? meta.tokenId;
  const scope: VaultCallerScope = {
    access: meta.access,
    write: normalizeFolders(meta.vaultWrite),
    read: normalizeFolders(meta.vaultRead),
    agentLabel: meta.label || deviceId,
    deviceId,
    vaultWritesLimit:
      meta.access === "assist" ? assistBudgetLimit(meta.budgets, "vaultWrites") : null,
    writer: vaultWriterOf(meta),
  };
  // B-01: `assist` never writes the memory folder or the profile note (rule 7); every
  // other caller only when the brain tool that owns them is "Always allow".
  if (meta.access !== "assist") {
    const memory = brainPathReason(meta, "memory");
    const profile = brainPathReason(meta, "profile");
    if (memory || profile) {
      scope.reserved = { ...(memory ? { memory } : {}), ...(profile ? { profile } : {}) };
    }
  }
  return scope;
}

/**
 * MSR-06: what one caller may see of the vault — the read rules of the
 * wrapper below, shared with the search index (`vault_search` applies them
 * to the index before ranking and counting).
 *
 *   - `visible(path)`: listed by tree/search/recent (readable, and not
 *     another agent's note under the agents folder);
 *   - `canRead(path)`: a normalised path inside the read folders (or no
 *     read restriction);
 *   - `folder(f)`: the folder argument to use for a listing, and whether it
 *     is allowed at all (throws `VaultZonePathError` on a malformed folder).
 *
 * `scope === null` (server code, the owner on loopback) sees everything.
 * `layouts`: whose agents folders rule 8 hides (the current layout; both
 * during a reorganisation).
 */
export interface VaultReadFilter {
  visible(path: string): boolean;
  canRead(path: string): boolean;
  folder(folder: string | undefined): { arg: string | undefined; ok: boolean };
  /**
   * MSR-06: the folders the caller may read (with a trailing slash), or null
   * when no read zone applies. A pre-filter for stores that filter on
   * metadata (the vector index); `visible` stays the rule.
   */
  readPrefixes: string[] | null;
}

export function vaultReadFilter(
  scope: VaultCallerScope | null,
  layouts: readonly ZoneLayout[] = currentZoneLayouts()
): VaultReadFilter {
  if (scope === null) {
    return {
      visible: () => true,
      canRead: () => true,
      folder: (f) => ({ arg: f, ok: true }),
      readPrefixes: null,
    };
  }
  const s = scope;
  const zonedWrites = s.access === "assist" || s.write !== null;
  const zonedReads = s.read !== null;
  const zoned = zonedWrites || zonedReads;

  /** In one of the caller's own folders (read or write). */
  function own(p: string): boolean {
    return (s.read !== null && isInZone(p, s.read)) || (s.write !== null && isInZone(p, s.write));
  }

  function canRead(p: string): boolean {
    return s.read === null || own(p);
  }

  return {
    canRead,
    readPrefixes: zonedReads ? [...new Set([...(s.read ?? []), ...(s.write ?? [])])] : null,
    visible(path: string): boolean {
      // Legacy caller (no folder, not assist): only other agents' notes leave
      // the listings; stored paths are compared as they are.
      if (!zoned) return !isAgentsPath(path, layouts);
      let p: string;
      try {
        p = normalizeZonePath(path);
      } catch {
        // silent-swallow-ok: a stored path that cannot be normalised is not
        // listed to a scoped caller.
        return false;
      }
      if (!canRead(p)) return false;
      return !isAgentsPath(p, layouts) || own(p);
    },
    folder(folder: string | undefined) {
      if (!zonedReads) return { arg: folder, ok: true };
      const f = normalizeZonePath(folder ?? "");
      const zone = [...(s.read ?? []), ...(s.write ?? [])];
      const ok = isFolderInZone(f, zone) || isFolderAboveZone(f, zone);
      return { arg: f === "" ? undefined : f, ok };
    },
  };
}

/** Wrap `inner` for one caller. `scope === null` returns `inner` itself. */
export function scopedVaultBackend(
  inner: VaultBackend,
  scope: VaultCallerScope | null,
  deps: ScopedVaultDeps = {}
): VaultBackend {
  if (scope === null) return inner;
  const s = scope;
  const isAssist = s.access === "assist";
  const zonedWrites = isAssist || s.write !== null;
  const zonedReads = s.read !== null;
  const zoned = zonedWrites || zonedReads;
  // One fresh read of the layout per wrapper (one tool call).
  let stateP: Promise<VaultLayoutState> | null = null;
  const layoutState = (): Promise<VaultLayoutState> =>
    (stateP ??= (deps.layoutState ?? (() => getVaultLayoutState()))());
  /** The layouts whose reserved folders apply (both during a reorganisation). */
  const zoneLayouts = async (): Promise<ZoneLayout[]> => {
    const layouts = zoneLayoutsOf(await layoutState());
    if (!deps.contextPath) return layouts;
    const ctx = await deps.contextPath();
    return layouts.map((l) => ({ ...l, contextPath: ctx }));
  };
  const consumeVaultWrite =
    deps.consumeVaultWrite ??
    ((deviceId: string, limit: number) => consumeBudget({ deviceId, kind: "vaultWrites", limit }));

  /** Normalise for comparison; the error is the caller's, not the storage's. */
  function norm(path: string): string {
    try {
      return normalizeZonePath(path);
    } catch (err) {
      if (err instanceof VaultZonePathError) throw new VaultZoneError(err.message);
      throw err;
    }
  }

  /** The read rules with this call's layouts (rule 8 hides their agents folders). */
  let filterP: Promise<VaultReadFilter> | null = null;
  const readFilter = (): Promise<VaultReadFilter> =>
    (filterP ??= zoneLayouts().then((l) => vaultReadFilter(s, l)));
  // Folder arguments and read zones do not depend on the layout.
  const filter = vaultReadFilter(s, []);
  const canRead = filter.canRead;

  /**
   * The folder a listing is asked for, or `null` when it lies outside the
   * read folders. `undefined` folder = the root.
   */
  function listedFolder(folder: string | undefined): { arg: string | undefined; ok: boolean } {
    try {
      return filter.folder(folder);
    } catch (err) {
      if (err instanceof VaultZonePathError) throw new VaultZoneError(err.message);
      throw err;
    }
  }

  const readable = (): string[] => [...(s.read ?? []), ...(s.write ?? [])];

  function outside(what: string): VaultZoneError {
    return new VaultZoneError(
      `${what} is outside this client's vault folders. The owner sets them in Doggybrain → Profiles (Accounts & data).`
    );
  }

  function readPath(path: string): string {
    if (!zonedReads) return zoned ? norm(path) : path;
    const p = norm(path);
    if (!canRead(p)) throw outside(`"${p}"`);
    return p;
  }

  /** B-01: a path whose brain tool is not "Always allow" for this caller. */
  async function refuseReserved(path: string): Promise<void> {
    const r = s.reserved;
    if (!r || (!r.memory && !r.profile)) return;
    let p: string;
    try {
      p = normalizeZonePath(path);
    } catch {
      // silent-swallow-ok: compared as given (the storage refuses a bad path).
      p = path.replace(/^(\.\/|\/)+/, "");
    }
    const why = (reason: ReservedReason, tool: string, what: string) =>
      reason === "approval"
        ? `"${p}" is ${what}: for this client, ${tool} needs the owner's approval, so this path is written only through ${tool} (the change becomes a proposal or an approval request), never with a generic vault write.`
        : `"${p}" is ${what}, and ${tool} is blocked by this client's profile: it cannot write there. The owner can change it in Doggybrain → Profiles.`;
    const layouts = await zoneLayouts();
    if (r.memory && isMemoryPath(p, layouts)) {
      const memoryDir = (await layoutState()).layout.memoryDir;
      throw new VaultZoneError(
        why(r.memory, "memory_remember", `in ${memoryDir} (remembered facts)`)
      );
    }
    if (r.profile && isProfileNoteOf(p, layouts)) {
      throw new VaultZoneError(why(r.profile, "my_context_update", "the profile note (About you)"));
    }
  }

  /** §3.3: nothing is written under a folder being moved (source or destination). */
  async function refuseWhileMoving(path: string): Promise<void> {
    const { reorganizing } = await layoutState();
    if (!reorganizing) return;
    let p: string;
    try {
      p = normalizeZonePath(path);
    } catch {
      // silent-swallow-ok: compared as given (the storage refuses a bad path).
      p = path.replace(/^(\.\/|\/)+/, "");
    }
    if (movingMappingOf(p, reorganizing)) throw new VaultReorganizingError();
  }

  async function writePath(path: string): Promise<string> {
    await refuseReserved(path);
    await refuseWhileMoving(path);
    if (!zonedWrites) return path;
    const p = norm(path);
    if (!s.write || s.write.length === 0) {
      const agents = (await layoutState()).layout.agentsDir;
      throw new VaultZoneError(
        `This client has no vault write folder: it cannot write, move or delete notes. The owner can give it one (for example ${agents}<name>/) in Doggybrain → Profiles (Accounts & data).`
      );
    }
    if (!isInZone(p, s.write)) throw outside(`"${p}"`);
    if (isAssist && isReservedForAssist(p, await zoneLayouts())) {
      throw new VaultZoneError(
        `"${p}" is reserved (${(await layoutState()).layout.memoryDir} and the profile note): a client whose profile is Asks first can never write it.`
      );
    }
    return p;
  }

  const consumeVaultWrites =
    deps.consumeVaultWrites ??
    (deps.consumeVaultWrite
      ? consumeOneByOne
      : (deviceId: string, limit: number, count: number) =>
          consumeBudgetMany({ deviceId, kind: "vaultWrites", limit, count }));
  const releaseVaultWrites =
    deps.releaseVaultWrites ??
    (deps.consumeVaultWrite
      ? async () => undefined
      : (deviceId: string, count: number) =>
          releaseBudget({ deviceId, kind: "vaultWrites", count }));

  const vaultWritesUsed =
    deps.vaultWritesUsed ??
    (deps.consumeVaultWrite
      ? async () => null
      : async (deviceId: string) => (await readBudgetUsage(deviceId)).vaultWrites);

  /**
   * Lot B (§5.1): a batch spends one `vaultWrites` per operation — all
   * checked before the first one is spent, so a batch over today's limit is
   * refused whole and costs nothing.
   */
  async function chargeWrites(n: number): Promise<void> {
    if (!isAssist || n === 0) return;
    const limit = s.vaultWritesLimit ?? assistBudgetLimit(null, "vaultWrites");
    const outcome = await consumeVaultWrites(s.deviceId, limit, n);
    if (outcome.ok) return;
    if (outcome.reason === "exhausted") {
      throw new VaultZoneError(
        `This batch needs ${n} vault writes and this client has ${Math.max(0, limit - outcome.used)} left today (daily limit ${limit}). Nothing was written: split the batch, or ask the owner to raise the limit in Doggybrain → Profiles.`
      );
    }
    throw new VaultZoneError(budgetRefusalText("vaultWrites", outcome));
  }

  /** Lot B: the writes counted for operations that did not happen are given back. */
  async function refundWrites(n: number): Promise<void> {
    if (!isAssist || n <= 0) return;
    await releaseVaultWrites(s.deviceId, n).catch(() => undefined);
  }

  /** The legacy count (tests replacing `consumeVaultWrite`): checked, then one by one. */
  async function consumeOneByOne(deviceId: string, limit: number, n: number) {
    const used = await vaultWritesUsed(deviceId).catch(() => null);
    if (used !== null && used + n > limit) {
      return { ok: false as const, reason: "exhausted" as const, used, limit };
    }
    for (let i = 0; i < n; i++) {
      const outcome = await consumeVaultWrite(deviceId, limit);
      if (!outcome.ok) {
        await releaseVaultWrites(deviceId, i).catch(() => undefined);
        return outcome;
      }
    }
    return { ok: true as const, used: (used ?? 0) + n, limit };
  }

  async function chargeWrite(): Promise<void> {
    if (!isAssist) return;
    const limit = s.vaultWritesLimit ?? assistBudgetLimit(null, "vaultWrites");
    const outcome = await consumeVaultWrite(s.deviceId, limit);
    if (!outcome.ok) throw new VaultZoneError(budgetRefusalText("vaultWrites", outcome));
  }

  /** Rule 6: the frontmatter an `assist` write always carries. */
  async function markForAssist(p: string, content: string): Promise<string> {
    let existingExternal = false;
    try {
      existingExternal = noteProvenance((await inner.read(p)).content) === "external";
    } catch (err) {
      // A new note has no provenance to keep; any other error fails closed.
      if (!(err instanceof VaultNotFoundError)) throw err;
    }
    const declared = parseNoteFrontmatter(content)?.provenance;
    const declaredExternal =
      typeof declared === "string" && declared.trim().toLowerCase() === "external";
    const marked = setFrontmatterFields(content, {
      provenance: existingExternal || declaredExternal ? "external" : "assistant",
      agent: s.agentLabel,
    });
    // B-03: what is stored must read back with this client's label, or the
    // note would lose its untrusted framing.
    if (parseNoteFrontmatter(marked)?.agent !== s.agentLabel) {
      throw new VaultZoneError(
        "The note's frontmatter cannot carry this client's label (agent:). Write it without YAML anchors or aliases."
      );
    }
    return marked;
  }

  // Lot A (spec §4.1): the concurrency layer and the commit identity, after
  // the zone checks and before the budget is charged (a refusal costs nothing).
  // Security review: a refusal shows nothing of a note outside the read folders.
  const guard = s.writer
    ? createWriteGuard(inner, s.writer, { canRead: canReadPathSafe, ...deps.writes })
    : null;

  const wrapped: VaultBackend = {
    kind: inner.kind,

    async read(path) {
      return inner.read(readPath(path));
    },

    async write(path, content, opts) {
      const p = await writePath(path);
      const perform = async (o: typeof opts) => {
        const body = isAssist ? await markForAssist(p, content) : content;
        await chargeWrite();
        return inner.write(p, body, o);
      };
      return guard ? guard.write(p, opts, perform) : perform(opts);
    },

    async delete(path, opts) {
      const p = await writePath(path);
      const perform = async (o: typeof opts) => {
        await chargeWrite();
        return inner.delete(p, o);
      };
      return guard ? guard.delete(p, opts, perform) : perform(opts);
    },

    async move(from, to, opts) {
      const f = await writePath(from);
      const t = await writePath(to);
      // Security review: a move copies its source — the caller must be able to read it.
      if (zonedReads && !canReadPathSafe(f)) throw outside(`"${f}"`);
      const perform = async (o: typeof opts) => {
        await chargeWrite();
        return inner.move(f, t, o);
      };
      return guard ? guard.move(f, t, opts, perform) : perform(opts);
    },

    /**
     * Lot B (§5.1): every operation goes through the checks of its
     * single-note tool — paths, reorganisation, reservations (rule 7,
     * B-01), write folders, read access to a move's source — then the
     * concurrency rules (lot A), all before anything is written; a refusal
     * names the operation (`VaultBatchOpError`). An `assist` client's notes
     * are marked (rule 6) and one `vaultWrites` is spent per operation.
     */
    async batch(ops, opts) {
      const checked: VaultBatchOp[] = [];
      for (const [i, op] of ops.entries()) {
        try {
          if (op.op === "move") {
            const f = await writePath(op.from);
            const t = await writePath(op.to);
            // As vault_move: a move copies its source — the caller must be able to read it.
            if (zonedReads && !canReadPathSafe(f)) throw outside(`"${f}"`);
            checked.push({ ...op, from: f, to: t });
          } else {
            checked.push({ ...op, path: await writePath(op.path) });
          }
        } catch (err) {
          throw new VaultBatchOpError(i, op.op, err);
        }
      }
      checkBatchShape(checked, (p) => {
        try {
          return normalizeZonePath(p);
        } catch {
          // silent-swallow-ok: compared as given (the storage refuses a bad path).
          return p;
        }
      });
      const perform = async (changes: VaultBatchOp[], o: BatchOptions) => {
        const ready = isAssist
          ? await Promise.all(
              changes.map(async (c) =>
                c.op === "write" ? { ...c, content: await markForAssist(c.path, c.content) } : c
              )
            )
          : changes;
        // Counted per attempt, given back when the storage refuses it (a
        // conflict, a failure) or for the operations a Drive batch did not apply.
        await chargeWrites(ready.length);
        let outcome: VaultBatchOutcome;
        try {
          outcome = inner.batch
            ? await inner.batch(ready, o)
            : await sequentialBatch(inner, ready, o);
        } catch (err) {
          await refundWrites(ready.length);
          throw err;
        }
        await refundWrites(outcome.results.filter((r) => r.status !== "applied").length);
        return outcome;
      };
      if (guard) {
        return guard.batch(checked, opts, perform, {
          atomic: typeof inner.batch === "function" && inner.kind !== "drive",
        });
      }
      // No writer (no concurrency layer): appends resolved here, the marking needs the whole text.
      return perform(await resolveAppends((p) => inner.read(p), checked), opts ?? {});
    },

    async list(folder) {
      if (!zonedReads) return inner.list(zoned && folder !== undefined ? norm(folder) : folder);
      const { arg, ok } = listedFolder(folder);
      if (!ok) throw outside(`Folder "${folder ?? "/"}"`);
      const zone = readable();
      const entries = await inner.list(arg);
      return entries.filter((e) => {
        // A file listed by its folder stays visible, under the agents folder too
        // (explicit browsing, like a read by path).
        if (e.type === "file") return canReadPathSafe(e.path);
        let d: string;
        try {
          d = normalizeZonePath(e.path);
        } catch {
          // silent-swallow-ok: an unreadable folder name is not listed.
          return false;
        }
        return isFolderInZone(d, zone) || isFolderAboveZone(d, zone);
      });
    },

    async tree(folder) {
      const { arg, ok } = listedFolder(folder);
      if (!ok) throw outside(`Folder "${folder ?? "/"}"`);
      const files = await inner.tree(zonedReads ? arg : folder);
      const { visible } = await readFilter();
      return files.filter((f) => visible(f.path));
    },

    async search(query, opts) {
      const { arg, ok } = listedFolder(opts.folder);
      if (!ok) {
        return {
          results: [],
          totalCount: 0,
          method: inner.kind === "kv" ? "kv_index" : "tree_grep",
        };
      }
      const out = await inner.search(query, zonedReads ? { ...opts, folder: arg } : opts);
      const { visible } = await readFilter();
      const results = out.results.filter((r) => visible(r.path));
      const removed = out.results.length - results.length;
      return { ...out, results, totalCount: Math.max(results.length, out.totalCount - removed) };
    },

    async recent(limit, opts) {
      const { arg, ok } = listedFolder(opts?.folder);
      if (!ok) return [];
      const notes = await inner.recent(limit, zonedReads && opts ? { ...opts, folder: arg } : opts);
      const { visible } = await readFilter();
      const shown = notes.filter((n) => visible(n.path));
      return guard ? guard.recent(shown) : shown;
    },

    async stats(folder) {
      // Without read folders the aggregate is the legacy one.
      if (!zonedReads) return inner.stats(folder);
      return computeStats(await wrapped.tree(folder));
    },

    async health() {
      return inner.health();
    },

    // The two optional methods are ALWAYS defined: with the backend's index
    // when it has one, else as the same tree scan the tools fall back to.
    async linkCandidates(path) {
      if (inner.linkCandidates) {
        const { visible } = await readFilter();
        return (await inner.linkCandidates(path)).filter((p) => visible(p));
      }
      return (await wrapped.tree()).map((f) => f.path);
    },

    async dueCandidates(folder) {
      if (inner.dueCandidates) {
        const { arg, ok } = listedFolder(folder);
        if (!ok) return [];
        const { visible } = await readFilter();
        return (await inner.dueCandidates(zonedReads ? arg : folder)).filter((p) => visible(p));
      }
      return (await wrapped.tree(folder)).map((f) => f.path);
    },
  };

  /** A file entry of `list`: readable (other agents' notes stay listable by folder). */
  function canReadPathSafe(path: string): boolean {
    try {
      return canRead(normalizeZonePath(path));
    } catch {
      // silent-swallow-ok: not listed.
      return false;
    }
  }

  return wrapped;
}

/**
 * Whether the current MCP caller may read `path` by its path (its read
 * folders; everything without them). Used where a note is read from
 * somewhere else than the storage (the version kept by lot A).
 */
export function callerCanReadPath(path: string): boolean {
  const scope = vaultScopeOf(getCallerMeta());
  if (!scope) return true;
  try {
    return vaultReadFilter(scope, []).canRead(normalizeZonePath(path));
  } catch {
    // silent-swallow-ok: a path that cannot be normalised is not readable.
    return false;
  }
}

/**
 * The vault backend for the current MCP caller: what the vault tools and
 * the `vault://` resources use. Server code that acts for the owner
 * (`my_context`, the dashboard, exports) keeps `getVaultBackend()`.
 */
export function getCallerVaultBackend(opts: { owner?: "memory" } = {}): VaultBackend {
  const scope = vaultScopeOf(getCallerMeta());
  // B-01: the memory tools write the memory folder themselves (their own gate and
  // proposals already applied): the reservation is for the other tools.
  if (opts.owner === "memory" && scope?.reserved?.memory) {
    const { memory: _m, ...rest } = scope.reserved;
    scope.reserved = rest;
  }
  const backend = scopedVaultBackend(getVaultBackend(), scope);
  if (scope) return backend;
  // No client (the owner on loopback): writes as before; vault_recent still
  // names the client that wrote a note last (WRT-07).
  return {
    ...backend,
    recent: async (limit, o) => attachRecentAuthors(await backend.recent(limit, o), backend.kind),
  };
}
