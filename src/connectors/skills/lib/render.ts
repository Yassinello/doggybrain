import type { Skill } from "../store";
import { REMOTE_SKILL_PENDING_TEXT, isRemotePendingReview } from "./remote-fetcher";
import { layoutSkillVars, type VaultLayout } from "@/core/vault-layout";
import { currentVaultLayout } from "@/core/vault-layout-store";

/**
 * Mustache-lite argument injection.
 *
 * Replaces {{argName}} in content with the provided value.
 * For any argument that was NOT referenced via a placeholder but was passed
 * at call time, append it at the end as `**name**: value`.
 *
 * Vault spec lot C (LAY-04): the vault layout's variables
 * (`{{vault_daily_dir}}`, `{{vault_daily_note}}`, `{{vault_agents_dir}}`…,
 * `layoutSkillVars`) are rendered too, and they win: an argument of the
 * same name never replaces them (it is ignored). Rendering is one pass, so
 * an argument's value is never rendered again.
 */
export function renderSkill(
  skill: Skill,
  args: Record<string, unknown>,
  layout: VaultLayout = currentVaultLayout()
): string {
  // 2026-12 review: a remote skill whose content was never reviewed serves nothing.
  if (!skill.content && isRemotePendingReview(skill)) return REMOTE_SKILL_PENDING_TEXT;
  // For remote skills, use cached content if source content is empty.
  let content = skill.content;
  if ((!content || content.length === 0) && skill.source.type === "remote") {
    content = skill.source.cachedContent ?? "";
  }

  const used = new Set<string>();
  const vars = layoutSkillVars(layout);
  const isLayoutVar = (name: string) => Object.prototype.hasOwnProperty.call(vars, name);

  // SV6-3 (FUZZ-01): use Object.prototype.hasOwnProperty.call rather
  // than `name in args`. The `in` operator walks the prototype chain, so
  // `{{toString}}` would hit `Object.prototype.toString` and render the
  // native function source — both surprising for users and a minor info
  // leak in shared deployments. Only own enumerable keys count.
  const rendered = content.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_m, name) => {
    if (isLayoutVar(name)) return vars[name]!;
    if (Object.prototype.hasOwnProperty.call(args, name)) {
      used.add(name);
      return String(args[name] ?? "");
    }
    return "";
  });

  const tail: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (used.has(k) || isLayoutVar(k)) continue;
    if (v === undefined || v === null || v === "") continue;
    tail.push(`**${k}**: ${String(v)}`);
  }

  if (tail.length === 0) return rendered;
  return `${rendered}\n\n${tail.join("\n")}`;
}
