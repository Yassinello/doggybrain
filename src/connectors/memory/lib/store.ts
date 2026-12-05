/**
 * MEM-02..04 — the memory notes in the vault, through any `VaultBackend`.
 *
 * The tools hand in the CALLER's vault (src/connectors/vault/lib/scoped.ts),
 * so the device's read and write folders apply to the memory folder like to any
 * other folder. The proposal handler (an accepted `fact` proposal) hands in
 * the owner's unscoped vault.
 *
 * Every write is a read-modify-write with the version just read
 * (`expectedVersion`): a note changed in between is never overwritten.
 */
import { VaultNotFoundError } from "@/core/connector-errors";
import { toMsg } from "@/core/error-utils";
import type { VaultBackend } from "@/connectors/vault/lib/backend";
import { parseMemoryNote, sameSubject, subjectPath, type MemoryFact } from "./format";
import type { MemorySource } from "./recall";

/** Notes read by one recall at most (a larger memory folder is narrowed by the vault search first). */
export const MAX_NOTES_SCANNED = 400;
const READ_CONCURRENCY = 8;

export interface LoadedNote extends MemorySource {
  sha: string;
}

export function isNotFound(err: unknown): boolean {
  return err instanceof VaultNotFoundError || /not found|404/i.test(toMsg(err));
}

async function readAll(vault: VaultBackend, paths: readonly string[]): Promise<LoadedNote[]> {
  const out: LoadedNote[] = [];
  for (let i = 0; i < paths.length; i += READ_CONCURRENCY) {
    const batch = paths.slice(i, i + READ_CONCURRENCY);
    const files = await Promise.all(
      batch.map(async (p) => {
        try {
          const f = await vault.read(p);
          return { path: f.path || p, content: f.content, sha: f.sha };
        } catch (err) {
          if (isNotFound(err)) return null;
          throw err;
        }
      })
    );
    for (const f of files) if (f) out.push(f);
  }
  return out;
}

/** Markdown notes under the memory folder (the layout's `memoryDir`), path order. */
export async function memoryNotePaths(vault: VaultBackend, memoryDir: string): Promise<string[]> {
  const tree = await vault.tree(memoryDir);
  return tree
    .map((t) => t.path)
    .filter((p) => p.startsWith(memoryDir) && p.toLowerCase().endsWith(".md"))
    .sort();
}

/**
 * The notes a recall looks at: all of the memory folder when it is small enough;
 * otherwise the notes the vault search finds for the query (or subject)
 * inside the memory folder, up to the cap.
 */
export async function loadMemoryNotes(
  vault: VaultBackend,
  memoryDir: string,
  hint?: string
): Promise<{ notes: LoadedNote[]; truncated: boolean }> {
  const paths = await memoryNotePaths(vault, memoryDir);
  if (paths.length <= MAX_NOTES_SCANNED)
    return { notes: await readAll(vault, paths), truncated: false };
  if (hint && hint.trim()) {
    const found = await vault.search(hint, {
      folder: memoryDir,
      limit: MAX_NOTES_SCANNED,
      page: 1,
    });
    const hits = found.results.map((r) => r.path).filter((p) => p.startsWith(memoryDir));
    return { notes: await readAll(vault, hits.slice(0, MAX_NOTES_SCANNED)), truncated: true };
  }
  return { notes: await readAll(vault, paths.slice(-MAX_NOTES_SCANNED)), truncated: true };
}

/**
 * The note of a subject: `<memory>/<slug>.md`, else a note of the memory folder whose
 * title is the same subject. `file: null` when the subject is new (the
 * path is then where its note will be created).
 */
export async function findSubjectNote(
  vault: VaultBackend,
  subject: string,
  memoryDir: string
): Promise<{ path: string; file: LoadedNote | null }> {
  const path = subjectPath(subject, memoryDir);
  if (!path) throw new Error("The subject needs at least one letter or digit.");
  try {
    const f = await vault.read(path);
    return { path, file: { path, content: f.content, sha: f.sha } };
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  // A note named otherwise (hand-made) whose title is this subject.
  const paths = await memoryNotePaths(vault, memoryDir);
  if (paths.length <= MAX_NOTES_SCANNED) {
    for (const n of await readAll(vault, paths)) {
      const title = parseMemoryNote(n.content).title;
      if (title && sameSubject(title, subject)) return { path: n.path, file: n };
    }
  }
  return { path, file: null };
}

/** Where a fact id lives: the first note of the memory folder that has it. */
export async function findFact(
  vault: VaultBackend,
  id: string,
  memoryDir: string
): Promise<{ note: LoadedNote; fact: MemoryFact } | null> {
  const paths = await memoryNotePaths(vault, memoryDir);
  for (let i = 0; i < paths.length; i += READ_CONCURRENCY * 4) {
    const notes = await readAll(vault, paths.slice(i, i + READ_CONCURRENCY * 4));
    for (const note of notes) {
      const fact = parseMemoryNote(note.content).facts.find((f) => f.id === id);
      if (fact) return { note, fact };
    }
  }
  return null;
}

/** Today, UTC, as YYYY-MM-DD. */
export function today(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}
