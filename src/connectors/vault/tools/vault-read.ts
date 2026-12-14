import { z } from "zod";
import { loadVaultYaml } from "../lib/yaml-safe";
import {
  callerAgentContentPath,
  callerAuditsRefusal,
  callerCanReadPath,
  getCallerVaultBackend,
  VaultZoneError,
} from "../lib/scoped";
import { markAgentContent } from "@/core/untrusted-content";
import { readFirstExisting } from "../lib/backend";
import { withMarkdownExtension } from "../lib/paths";
import { readPreviousVersions, rememberCallerRead } from "../lib/concurrency";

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

  const { frontmatter, unreadable, body } = parseNote(file.content);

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
 * caller's read folders. The last 3 such versions are kept.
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
  // Lot M3: an audit report's kept versions follow the report's own rule.
  const audits = await callerAuditsRefusal(path, "read");
  if (audits) throw new VaultZoneError(audits);
  const kept = await readPreviousVersions(path);
  const prev = kept[0];
  if (!prev) {
    return {
      ...text({ error: "not_found", message: `No replaced version of ${path} is kept.` }),
      isError: true,
    };
  }
  // Parsed like vault_read, so an external or agent-written version is framed
  // as untrusted by the transport (src/core/untrusted-content.ts).
  const { frontmatter, unreadable, body } = parseNote(prev.content);
  // Lot D (security review): by its path too — an agents folder, or another
  // profile's hidden work folder — whatever its frontmatter says.
  if (await callerAgentContentPath(prev.path || path)) markAgentContent();
  return text({
    path: prev.path,
    previous: true,
    sha: prev.sha,
    replaced_at: prev.at,
    replaced_by: prev.by,
    frontmatter,
    ...(unreadable ? { frontmatterUnreadable: true } : {}),
    body,
    // The older kept versions (at most 3 in all), newest first.
    ...(kept.length > 1
      ? { older: kept.slice(1).map((v) => ({ sha: v.sha, replaced_at: v.at, replaced_by: v.by })) }
      : {}),
  });
}

/** The frontmatter (js-yaml) and body of a note; B-03: an unreadable block is flagged. */
function parseNote(content: string): {
  frontmatter: Record<string, unknown> | null;
  unreadable: boolean;
  body: string;
} {
  // Parse frontmatter with js-yaml
  let frontmatter: Record<string, unknown> | null = null;
  let unreadable = false;
  let body = content;

  if (content.startsWith("---")) {
    const endIndex = content.indexOf("\n---", 3);
    if (endIndex !== -1) {
      const yamlBlock = content.slice(4, endIndex);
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
      body = content.slice(endIndex + 4).trimStart();
    }
  }

  return { frontmatter, unreadable, body };
}
