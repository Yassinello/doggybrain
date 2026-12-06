/**
 * Vault spec lot D (RUL-02) — what each vault-writing tool would write,
 * from its arguments alone (`ToolDefinition.vaultTargets`). Pure.
 *
 * The transport reads them BEFORE running a call: a call that touches a
 * path under an `approval` rule goes through the owner's approval, and the
 * approved execution may write those paths only (src/core/vault-rules-store.ts).
 * A path ending with "/" is a folder: the tool names the note itself
 * (save_article from the article's title, memory_forget from the fact id).
 */
import type { VaultTargetContext } from "@/core/types";
import { withMarkdownExtension } from "./paths";

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function uniq(list: (string | null)[]): string[] {
  const out: string[] = [];
  for (const x of list) if (x !== null && !out.includes(x)) out.push(x);
  return out;
}

function folderOf(dir: string): string {
  return dir.endsWith("/") ? dir : `${dir}/`;
}

/** vault_write: the note, `.md` added when there is no extension. */
export function vaultWriteTargets(args: Record<string, unknown>): string[] {
  const p = str(args.path);
  return p === null ? [] : [withMarkdownExtension(p).path];
}

/** vault_append: the `.md` note, or a legacy note stored without extension. */
export function vaultAppendTargets(args: Record<string, unknown>): string[] {
  const p = str(args.path);
  return p === null ? [] : uniq([withMarkdownExtension(p).path, p]);
}

/** vault_delete: the path as given. */
export function vaultDeleteTargets(args: Record<string, unknown>): string[] {
  const p = str(args.path);
  return p === null ? [] : [p];
}

/** vault_move: both ends. */
export function vaultMoveTargets(args: Record<string, unknown>): string[] {
  return uniq([str(args.from), str(args.to)]);
}

/** save_article: the folder it saves into (the file name comes from the article). */
export function saveArticleTargets(
  args: Record<string, unknown>,
  ctx: VaultTargetContext
): string[] {
  const folder = str(args.folder)?.replace(/\/+$/, "") || ctx.articlesDir.replace(/\/+$/, "");
  return [folder ? `${folder}/` : ""].filter(Boolean);
}

/** vault_batch_write: every path of every operation (a move's both ends). */
export function vaultBatchWriteTargets(args: Record<string, unknown>): string[] {
  const ops = Array.isArray(args.ops) ? (args.ops as unknown[]) : [];
  const out: (string | null)[] = [];
  for (const raw of ops) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    if (o.op === "move") out.push(str(o.from), str(o.to));
    else if (o.op === "write" || o.op === "append") {
      const p = str(o.path);
      out.push(p === null ? null : withMarkdownExtension(p).path);
    } else out.push(str(o.path));
  }
  return uniq(out);
}

/** memory_remember / memory_forget: the memory folder (the note is named by the subject or the fact). */
export function memoryTargets(_args: Record<string, unknown>, ctx: VaultTargetContext): string[] {
  return [folderOf(ctx.memoryDir)];
}

/** my_context_update: the profile note (vault mode; nothing is written there otherwise). */
export function myContextTargets(_args: Record<string, unknown>, ctx: VaultTargetContext) {
  return ctx.contextPath
    ? uniq([ctx.contextPath, withMarkdownExtension(ctx.contextPath).path])
    : [];
}
