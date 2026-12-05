import { z } from "zod";
import { getCallerVaultBackend } from "../lib/scoped";
import { writeConflictResult } from "../lib/concurrency";

export const vaultMoveSchema = {
  from: z.string().describe("Current path, e.g. Notes/note.md"),
  to: z.string().describe("New path, e.g. Projects/note.md"),
  message: z.string().optional().describe("Change message (the Git commit message on GitHub)"),
  overwrite: z
    .boolean()
    .optional()
    .describe(
      "Replace the note already at the destination (default false: the move is refused when the destination exists). The note replaced must have been read at its current version, else the move is refused once with its content."
    ),
};

export async function handleVaultMove(params: {
  from: string;
  to: string;
  message?: string | undefined;
  overwrite?: boolean | undefined;
}) {
  let result;
  try {
    result = await getCallerVaultBackend().move(params.from, params.to, {
      message: params.message,
      // The pre-lot-A message, kept when commits are authored by the token owner.
      ownerMessage: `Move ${params.from} → ${params.to} via Doggybrain`,
      overwrite: params.overwrite === true,
    });
  } catch (err) {
    // Lot A (WRT-01): the destination to replace was not read.
    const refused = writeConflictResult(err);
    if (refused) return refused;
    throw err;
  }

  if (result.deleteError !== undefined) {
    const msg = result.deleteError;
    // Write succeeded but delete failed — note is duplicated
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              action: "partial_move",
              from: params.from,
              to: params.to,
              warning: `Note copied to ${params.to} but failed to delete original: ${msg}. Manual cleanup needed.`,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            action: "moved",
            from: params.from,
            to: params.to,
            ...(result.overwrote ? { overwrote: result.overwrote } : {}),
          },
          null,
          2
        ),
      },
    ],
  };
}
