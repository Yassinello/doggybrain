import { z } from "zod";
import { VaultConflictError, VaultNotFoundError } from "@/core/connector-errors";
import { getCallerVaultBackend } from "../lib/scoped";
import { readFirstExisting, type VaultBackend, type VaultFile } from "../lib/backend";
import { withMarkdownExtension } from "../lib/paths";
import { ensureProvenance, noteProvenance } from "../lib/provenance";

export const vaultAppendSchema = {
  path: z.string().describe("Path to the note, e.g. Journal/2026-04-01.md"),
  content: z.string().describe("Content to append at the end of the note"),
  separator: z
    .string()
    .optional()
    .describe('Separator before appended content (default: "\\n\\n")'),
  create_if_missing: z
    .boolean()
    .optional()
    .describe(
      "Create the note with this content when it does not exist yet (default false: refused). Safe when several clients create the same note at once."
    ),
};

/**
 * Vault spec WRT-03: an append that lost a race (the note changed between
 * the read and the write) reads the note again and re-applies the append —
 * after 200, 400 and 800 ms plus jitter, 4 attempts in all.
 */
const APPEND_BACKOFF_MS = [200, 400, 800] as const;
const appendSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function readTarget(vault: VaultBackend, path: string): Promise<VaultFile | null> {
  // B1: a path without extension names `<path>.md` (what vault_write saves);
  // a legacy note stored without extension is still found and appended in place.
  const md = withMarkdownExtension(path);
  try {
    return await readFirstExisting(vault, md.added ? [md.path, path] : [path]);
  } catch (err) {
    if (err instanceof VaultNotFoundError) return null;
    throw err;
  }
}

export async function handleVaultAppend(params: {
  path: string;
  content: string;
  separator?: string | undefined;
  create_if_missing?: boolean | undefined;
}) {
  const separator = params.separator ?? "\n\n";
  const vault = getCallerVaultBackend();
  const md = withMarkdownExtension(params.path);

  let attempt = 0;
  for (;;) {
    const file = await readTarget(vault, params.path);
    try {
      if (!file) {
        if (!params.create_if_missing) throw new VaultNotFoundError(md.path);
        // WRT-03: created atomically — a note created meanwhile by another
        // client is refused here, then read and appended to on the next turn.
        const content = ensureProvenance(params.content, "assistant");
        const result = await vault.write(md.path, content, {
          createOnly: true,
          tool: "vault_append",
          ownerMessage: `Append to ${md.path} via Doggybrain`,
        });
        return answer(params, result.path, result.sha, content, true);
      }
      // TRU-03: the note now holds model-written text, so it is tagged
      // `provenance: assistant` unless it already declares a provenance (an
      // `external` article stays `external`, an explicit value is kept).
      const newContent = ensureProvenance(file.content + separator + params.content, "assistant");
      // Write back with the version read (case 1 of the concurrency rules).
      const result = await vault.write(file.path, newContent, {
        expectedVersion: file.sha,
        tool: "vault_append",
        ownerMessage: `Append to ${file.path} via Doggybrain`,
      });
      return answer(params, result.path, result.sha, newContent, false);
    } catch (err) {
      if (!(err instanceof VaultConflictError) || attempt >= APPEND_BACKOFF_MS.length) throw err;
      const base = APPEND_BACKOFF_MS[attempt]!;
      attempt++;
      await appendSleep(base + Math.floor(Math.random() * base));
    }
  }
}

function answer(
  params: { path: string; content: string },
  path: string,
  sha: string,
  content: string,
  created: boolean
) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            path,
            sha,
            appendedLength: params.content.length,
            provenance: noteProvenance(content),
            ...(created ? { action: "created" } : {}),
            ...(path !== params.path
              ? { note: `Appended to ${path} (notes use the .md extension).` }
              : {}),
          },
          null,
          2
        ),
      },
    ],
  };
}
