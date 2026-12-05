import { z } from "zod";
import { getCallerVaultBackend } from "../lib/scoped";
import { writeConflictResult } from "../lib/concurrency";

export const vaultDeleteSchema = {
  path: z.string().describe("Path of the note to delete, e.g. Projects/old-note.md"),
  message: z
    .string()
    .optional()
    .describe("Change message for the deletion (the Git commit message on GitHub)"),
  sha: z
    .string()
    .optional()
    .describe(
      "Version (sha) of the note from a previous vault_read. The deletion is refused if the note changed since."
    ),
  overwrite: z
    .boolean()
    .optional()
    .describe(
      "Delete even if you have not read the note's current version (default false: such a deletion is refused with the note's current content)"
    ),
};

export async function handleVaultDelete(params: {
  path: string;
  message?: string | undefined;
  sha?: string | undefined;
  overwrite?: boolean | undefined;
}) {
  let result;
  try {
    result = await getCallerVaultBackend().delete(params.path, {
      message: params.message,
      expectedVersion: params.sha,
      tool: "vault_delete",
      ...(params.overwrite === true ? { overwrite: true } : {}),
    });
  } catch (err) {
    // Lot A (WRT-01): refused with the note's current content.
    const refused = writeConflictResult(err);
    if (refused) return refused;
    throw err;
  }

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            action: "deleted",
            path: result.path,
            ...(result.overwrote ? { overwrote: result.overwrote } : {}),
          },
          null,
          2
        ),
      },
    ],
  };
}
