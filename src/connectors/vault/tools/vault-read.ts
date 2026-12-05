import { z } from "zod";
import { loadVaultYaml } from "../lib/yaml-safe";
import { callerCanReadPath, getCallerVaultBackend, VaultZoneError } from "../lib/scoped";
import { readFirstExisting } from "../lib/backend";
import { withMarkdownExtension } from "../lib/paths";
import { readPreviousVersion, rememberCallerRead } from "../lib/concurrency";

export const vaultReadSchema = {
  path: z.string().describe("Path in the vault, e.g. Projects/cadens.md"),
  previous: z
    .boolean()
    .optional()
    .describe(
      "Read the version that an overwrite or a deletion replaced (Doggybrain database storage only; kept 7 days)"
    ),
};

export async function handleVaultRead(params: { path: string; previous?: boolean | undefined }) {
  // A path without extension also finds the note saved as `<path>.md`.
  const md = withMarkdownExtension(params.path);
  if (params.previous === true) return readPrevious(md.path);
  const file = await readFirstExisting(
    getCallerVaultBackend(),
    md.added ? [params.path, md.path] : [params.path]
  );
  // Lot A (WRT-01): this client has now read this version.
  await rememberCallerRead(file);

  // Parse frontmatter with js-yaml
  let frontmatter: Record<string, unknown> | null = null;
  let unreadable = false;
  let body = file.content;

  if (file.content.startsWith("---")) {
    const endIndex = file.content.indexOf("\n---", 3);
    if (endIndex !== -1) {
      const yamlBlock = file.content.slice(4, endIndex);
      try {
        const parsed = loadVaultYaml(yamlBlock);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          frontmatter = parsed as Record<string, unknown>;
        } else if (parsed !== null && parsed !== undefined) {
          unreadable = true;
        }
      } catch {
        // B-03: a block that cannot be read is framed as untrusted.
        unreadable = true;
        // Invalid YAML — return raw content without parsed frontmatter
      }
      body = file.content.slice(endIndex + 4).trimStart();
    }
  }

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            path: file.path,
            name: file.name,
            size: file.size,
            sha: file.sha,
            frontmatter,
            ...(unreadable ? { frontmatterUnreadable: true } : {}),
            body,
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * Vault spec §4.1: on the Doggybrain database storage, the version replaced
 * or deleted without having been read is kept 7 days. Only within the
 * caller's read folders (checked by listing the note's folder).
 */
async function readPrevious(path: string) {
  const vault = getCallerVaultBackend();
  const text = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  });
  if (vault.kind !== "kv") {
    return {
      ...text({
        error: "not_kept",
        message:
          vault.kind === "github"
            ? "Previous versions are in the repository history on GitHub."
            : "Previous versions are in the file's version history in Google Drive.",
      }),
      isError: true,
    };
  }
  // The caller's read rules apply to the kept version too.
  if (!callerCanReadPath(path)) {
    throw new VaultZoneError(
      `"${path}" is outside this client's vault folders. The owner sets them in Doggybrain → Profiles (Accounts & data).`
    );
  }
  const prev = await readPreviousVersion(path);
  if (!prev) {
    return {
      ...text({ error: "not_found", message: `No replaced version of ${path} is kept.` }),
      isError: true,
    };
  }
  return text({
    path: prev.path,
    previous: true,
    sha: prev.sha,
    replaced_at: prev.at,
    replaced_by: prev.by,
    body: prev.content,
  });
}
