"use client";

/**
 * Vault spec lot C (LAY-07): Memory → Storage → Folders — the vault layout.
 *
 * - Which folder holds what: the system folder (the vault root for the
 *   classic folders, or `_brain/`, decision 1), the daily notes folder
 *   (owner's request a), the articles folder; under "More folders", the
 *   memory and agents folders and the profile note, derived from the
 *   system folder unless changed.
 * - A preview of the tree, checked as you type (dot folders refused).
 * - The daily and articles folders change alone ("Save": nothing moves,
 *   new notes go to the new folder). A change of the system folders goes
 *   through "Check the plan" (a dry run: every move, the destinations
 *   already taken, the client and profile folders rewritten, the skills to
 *   update), then "Reorganize" (one commit per 300 notes on GitHub), with
 *   its progress; it resumes when the page is opened again. "Undo" for 30
 *   days. The Obsidian advice comes first.
 *
 * API: /api/admin/vault/layout.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  BRAIN_SYSTEM_DIR,
  deriveLayout,
  normalizeLayoutFolder,
  validateLayout,
  type LayoutIssue,
  type LayoutMapping,
  type VaultLayout,
} from "@/core/vault-layout";
import { StatusBadge } from "../../components/list-rows";
import { forgetVaultLayout } from "./use-vault-layout";

const API = "/api/admin/vault/layout";

const BTN =
  "text-sm font-medium px-3 py-1.5 rounded-md border border-border hover:bg-bg-muted disabled:opacity-60";
const BTN_PRIMARY =
  "text-sm font-medium px-3 py-1.5 rounded-md bg-accent text-white hover:bg-accent/90 disabled:opacity-60";
const INPUT =
  "w-full min-w-0 rounded-md border border-border bg-bg px-2 py-1.5 text-sm font-mono text-text";

type Phase = "ready" | "move" | "switch" | "done";

interface ZoneRewrite {
  kind: "profile" | "client";
  id: string;
  name: string;
  field: "vaultWrite" | "vaultRead";
  from: string[];
  to: string[];
}

interface LayoutJob {
  id: string;
  kind: "reorganize" | "rollback" | "cancel";
  phase: Phase;
  storage: "kv" | "github" | "drive";
  from: VaultLayout;
  to: VaultLayout;
  mappings: LayoutMapping[];
  report: {
    moves: number;
    samples: Array<{ from: string; to: string }>;
    byMapping: Array<LayoutMapping & { files: number }>;
    conflicts: Array<{ from: string; to: string }>;
    zones: ZoneRewrite[];
    contextSetting: { from: string; to: string } | null;
    skills: Array<{ id: string; name: string; cites: string[] }>;
    exposures?: Array<{
      kind: "profile" | "client";
      id: string;
      name: string;
      field: "vaultWrite" | "vaultRead";
      folder: string;
      exposes: string;
    }>;
    warnings: string[];
  };
  items: number;
  cursor: number;
  commits: string[];
  batches: number;
  progress: { moved: number; already: number; failed: number };
  failures: Array<{ path: string; error: string }>;
  retry?: Array<{ f: string; t: string }>;
  finishedAt: string | null;
  error: string | null;
}

interface LayoutState {
  layout: VaultLayout;
  chosen: boolean;
  envSystemDir: string | null;
  envVariable: string | null;
  suggestion: VaultLayout | null;
  storage: "kv" | "github" | "drive";
  job: LayoutJob | null;
  undo: { from: VaultLayout; to: VaultLayout; finishedAt: string } | null;
  also?: VaultLayout | null;
  notice?: string | null;
}

async function call<T>(body?: unknown): Promise<T> {
  const res = await fetch(API, {
    credentials: "include",
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const data = (await res.json().catch(() => ({}))) as T & { message?: string; error?: string };
  if (!res.ok) throw new Error(data.message || data.error || `Request failed (${res.status})`);
  return data;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const WHAT: Record<LayoutMapping["what"], string> = {
  memory: "Remembered facts",
  agents: "Agents' work folders",
  context: "Profile note (About you)",
  daily: "Daily notes",
  articles: "Saved articles",
};

/** The folder fields the form edits. */
type Draft = Pick<
  VaultLayout,
  "systemDir" | "memoryDir" | "agentsDir" | "contextPath" | "dailyDir" | "articlesDir"
>;

function draftOf(l: VaultLayout): Draft {
  return {
    systemDir: l.systemDir,
    memoryDir: l.memoryDir,
    agentsDir: l.agentsDir,
    contextPath: l.contextPath,
    dailyDir: l.dailyDir,
    articlesDir: l.articlesDir,
  };
}

/** A folder field as typed → as it will be stored (best effort, for the preview). */
function folderOf(v: string): string {
  try {
    return v.trim() === "/" ? "" : normalizeLayoutFolder(v);
  } catch {
    return v.trim();
  }
}

/** The tree the layout gives (folders, then the profile note), for the preview. */
function TreePreview({ layout, label }: { layout: Draft; label: string }) {
  const rows: Array<{ path: string; what: string }> = [
    { path: layout.memoryDir, what: "remembered facts (reserved)" },
    { path: layout.agentsDir, what: "agents' work folders" },
    { path: layout.contextPath, what: "profile note (reserved)" },
    { path: layout.dailyDir, what: "daily notes" },
    { path: layout.articlesDir || "(vault root)", what: "saved articles" },
  ].sort((a, b) => a.path.localeCompare(b.path));
  return (
    <figure className="min-w-0">
      <figcaption className="text-xs font-semibold text-text">{label}</figcaption>
      <ul
        className="mt-1 rounded-md border border-border bg-bg-muted px-3 py-2 font-mono text-xs space-y-0.5"
        data-testid="layout-tree"
      >
        {rows.map((r) => (
          <li key={`${r.path}-${r.what}`} className="flex flex-wrap gap-x-2 min-w-0">
            <span className="text-text break-all">{r.path}</span>
            <span className="text-text-muted font-sans">— {r.what}</span>
          </li>
        ))}
      </ul>
    </figure>
  );
}

function Field({
  id,
  label,
  value,
  onChange,
  disabled,
  hint,
  issue,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  hint?: string;
  issue?: string | undefined;
}) {
  const hintId = `${id}-hint`;
  const issueId = `${id}-issue`;
  return (
    <div className="space-y-1 min-w-0">
      <label htmlFor={id} className="block text-xs font-medium">
        {label}
      </label>
      <input
        id={id}
        type="text"
        value={value}
        spellCheck={false}
        maxLength={200}
        disabled={disabled}
        aria-invalid={issue ? true : undefined}
        aria-describedby={
          [hint ? hintId : null, issue ? issueId : null].filter(Boolean).join(" ") || undefined
        }
        onChange={(e) => onChange(e.target.value)}
        className={INPUT}
      />
      {hint && (
        <p id={hintId} className="text-xs text-text-muted">
          {hint}
        </p>
      )}
      {issue && (
        <p id={issueId} role="alert" className="text-xs text-red">
          {issue}
        </p>
      )}
    </div>
  );
}

function Plan({ job }: { job: LayoutJob }) {
  const r = job.report;
  return (
    <div className="space-y-3 text-sm" data-testid="layout-plan">
      {r.moves === 0 ? (
        <p>Nothing to move: the new folders are used as soon as you confirm.</p>
      ) : (
        <>
          <p>
            <span className="font-semibold">{plural(r.moves, "file")}</span> will move
            {job.storage === "github" && job.batches > 0
              ? ` in ${plural(job.batches, "commit")} on GitHub`
              : ""}
            :
          </p>
          <ul className="list-disc pl-5 space-y-0.5">
            {r.byMapping.map((m) => (
              <li key={`${m.what}-${m.from}`} className="break-words">
                {WHAT[m.what]}: <code className="font-mono">{m.from}</code> →{" "}
                <code className="font-mono">{m.to}</code> ({plural(m.files, "file")})
              </li>
            ))}
          </ul>
          {r.samples.length > 0 && (
            <details>
              <summary className="cursor-pointer text-xs text-text-dim">
                See the first moves
              </summary>
              <ul className="mt-1 font-mono text-xs space-y-0.5">
                {r.samples.map((s) => (
                  <li key={s.from} className="break-all">
                    {s.from} → {s.to}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {r.conflicts.length > 0 && (
        <div
          role="alert"
          className="rounded-md border border-red/40 p-3"
          data-testid="layout-conflicts"
        >
          <p className="font-semibold text-red">
            {plural(r.conflicts.length, "destination")} already taken: nothing will move until you
            rename or move these notes.
          </p>
          <ul className="mt-1 font-mono text-xs space-y-0.5">
            {r.conflicts.slice(0, 10).map((c) => (
              <li key={c.from} className="break-all">
                {c.from} → {c.to}
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.zones.length > 0 && (
        <div>
          <p className="font-medium">Folders of your AI clients and profiles, rewritten:</p>
          <ul className="list-disc pl-5 text-xs space-y-0.5">
            {r.zones.map((z) => (
              <li key={`${z.kind}-${z.id}-${z.field}`} className="break-words">
                {z.kind === "profile" ? "Profile" : "Client"} “{z.name}” (
                {z.field === "vaultWrite" ? "writes" : "reads"}):{" "}
                <code className="font-mono">{z.from.join(", ")}</code> →{" "}
                <code className="font-mono">{z.to.join(", ")}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.contextSetting && (
        <p className="text-xs text-text-dim">
          About you will be read from <code className="font-mono">{r.contextSetting.to}</code>.
        </p>
      )}
      {r.skills.length > 0 && (
        <p className="text-xs text-text-dim" data-testid="layout-skills">
          {plural(r.skills.length, "installed skill")} still name an old folder (
          {r.skills.map((s) => s.name).join(", ")}): update them after the move, or reinstall the
          ritual templates (they follow your folders by themselves).
        </p>
      )}
      {r.warnings.map((w) => (
        <p key={w} className="text-xs text-orange-dark">
          {w}
        </p>
      ))}
    </div>
  );
}

function Progress({ job }: { job: LayoutJob }) {
  const pct = job.items === 0 ? 100 : Math.round((job.cursor / job.items) * 100);
  return (
    <div className="space-y-1" data-testid="layout-progress">
      <div className="flex items-center justify-between text-sm">
        <span>
          {job.kind === "cancel" ? "Moving notes back" : "Moving notes"} —{" "}
          {plural(job.cursor, "file")} of {job.items}
          {job.commits.length > 0 ? ` (${plural(job.commits.length, "commit")})` : ""}
        </span>
        <span className="text-text-dim">{pct}%</span>
      </div>
      <progress className="w-full" max={100} value={pct} aria-label="Reorganization progress" />
      <p className="text-xs text-text-muted">
        While it runs, AI clients cannot write in the folders that move (they are told to try again
        in a minute). You can close this page: it resumes when you open it again.
      </p>
    </div>
  );
}

export function VaultFoldersSection() {
  const [state, setState] = useState<LayoutState | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [moveDaily, setMoveDaily] = useState(false);
  const [moveArticles, setMoveArticles] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [confirmExposures, setConfirmExposures] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  const base = useId();

  const load = useCallback(async () => {
    try {
      const d = await call<LayoutState>();
      if (!d || !d.layout || typeof d.layout.memoryDir !== "string") return;
      if (!mounted.current) return;
      setState(d);
      setDraft(draftOf(d.layout));
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : "Could not load.");
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    // fire-and-forget OK: errors are shown in this section.
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const keepGoing = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      for (;;) {
        const d = await call<{ job: LayoutJob | null }>({ action: "step" });
        if (!mounted.current) return;
        setState((s) => (s ? { ...s, job: d.job } : s));
        if (!d.job || d.job.phase === "done" || d.job.phase === "ready") break;
      }
      forgetVaultLayout();
      await load();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : "The move stopped.");
      await load();
    } finally {
      running.current = false;
    }
  }, [load]);

  // A reorganisation left running resumes when the page opens.
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || !state?.job) return;
    resumed.current = true;
    if (state.job.phase === "move" || state.job.phase === "switch") {
      // fire-and-forget OK: progress and errors are shown in this section.
      void keepGoing();
    }
  }, [state, keepGoing]);

  if (!state || !draft) return null;

  const job = state.job;
  const running_ = job !== null && (job.phase === "move" || job.phase === "switch");
  const current = state.layout;
  const envLocked = state.envSystemDir !== null;

  const proposed: VaultLayout = {
    ...current,
    systemDir: folderOf(draft.systemDir),
    memoryDir: folderOf(draft.memoryDir),
    agentsDir: folderOf(draft.agentsDir),
    contextPath: draft.contextPath.trim(),
    dailyDir: folderOf(draft.dailyDir),
    articlesDir: folderOf(draft.articlesDir),
  };
  const check = validateLayout(proposed);
  const issues: Partial<Record<keyof VaultLayout, string>> = {};
  if (!check.ok) {
    for (const i of check.issues as LayoutIssue[]) issues[i.field] ??= i.message;
  }
  const systemChanged =
    proposed.memoryDir !== current.memoryDir ||
    proposed.agentsDir !== current.agentsDir ||
    proposed.contextPath !== current.contextPath;
  const userChanged =
    proposed.dailyDir !== current.dailyDir || proposed.articlesDir !== current.articlesDir;

  /** A new system folder: the derived folders follow it (the profile note too, unless custom). */
  const chooseSystemDir = (systemDir: string) => {
    const d = deriveLayout(folderOf(systemDir));
    const classicCtx = deriveLayout(current.systemDir).contextPath === current.contextPath;
    setDraft({
      ...draft,
      systemDir,
      memoryDir: d.memoryDir,
      agentsDir: d.agentsDir,
      contextPath: classicCtx ? d.contextPath : draft.contextPath,
    });
  };

  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    setBusy(action);
    setError(null);
    setInfo(null);
    try {
      const d = await call<{ job?: LayoutJob | null } & Partial<LayoutState>>({
        action,
        ...extra,
      });
      if (action === "save") {
        forgetVaultLayout();
        setInfo("Saved. New notes go to the new folders; nothing was moved.");
        await load();
        return;
      }
      if (action === "close" || action === "keep-other") {
        await load();
        return;
      }
      setState((s) => (s ? { ...s, job: d.job ?? null } : s));
      if (d.job && (d.job.phase === "move" || d.job.phase === "switch")) {
        // fire-and-forget OK: progress and errors are shown in this section.
        void keepGoing();
      } else if (action === "cancel" || d.job?.phase === "done") {
        // A small vault is moved by the first step: read the new layout now.
        forgetVaultLayout();
        await load();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  };

  const off = busy !== null || running_;
  const systemChoice =
    folderOf(draft.systemDir) === ""
      ? "root"
      : folderOf(draft.systemDir) === BRAIN_SYSTEM_DIR
        ? "brain"
        : "custom";
  const undoUntil = state.undo
    ? new Date(Date.parse(state.undo.finishedAt) + 30 * 24 * 3600 * 1000)
    : null;

  return (
    <section
      aria-labelledby={`${base}-title`}
      className="border border-border rounded-lg p-4 space-y-4"
      data-testid="vault-folders"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={`${base}-title`} className="text-base font-semibold">
          Folders
        </h2>
        <StatusBadge tone={state.chosen ? "ok" : "neutral"}>
          {current.systemDir ? `In ${current.systemDir}` : "Classic folders"}
        </StatusBadge>
      </div>
      <p className="text-sm text-text-dim">
        Where Doggybrain keeps its own notes in your vault (remembered facts, your agents&apos;
        folders, About you) and where today&apos;s notes and saved articles go. Every AI client,
        skill and permission follows these folders.
      </p>

      {state.notice && (
        <div
          className="rounded-md border border-orange-dark/40 p-3 text-sm space-y-2"
          role="status"
          data-testid="layout-notice"
        >
          <p>{state.notice}</p>
          {state.also && (
            <button
              type="button"
              className={BTN}
              disabled={off}
              onClick={() => void act("keep-other")}
            >
              Keep {state.also.systemDir || "the classic folders"} as ordinary notes
            </button>
          )}
        </div>
      )}

      {error && (
        <p className="text-xs text-red" role="alert">
          {error}
        </p>
      )}
      {info && (
        <p className="text-xs text-green" role="status">
          {info}
        </p>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <TreePreview layout={draftOf(current)} label="Now" />
        {(systemChanged || userChanged) && check.ok && (
          <TreePreview layout={draftOf(check.layout)} label="After the change" />
        )}
      </div>

      {!running_ && job?.phase !== "ready" && job?.phase !== "done" && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
          }}
          aria-label="Vault folders"
        >
          <fieldset className="space-y-1" disabled={envLocked || off}>
            <legend className="text-xs font-medium">System folder</legend>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name={`${base}-system`}
                className="mt-1"
                checked={systemChoice === "root"}
                onChange={() => chooseSystemDir("")}
              />
              <span>Classic folders at the root of the vault</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name={`${base}-system`}
                className="mt-1"
                checked={systemChoice === "brain"}
                onChange={() => chooseSystemDir(BRAIN_SYSTEM_DIR)}
              />
              <span>
                Everything in <code className="font-mono">{BRAIN_SYSTEM_DIR}</code> (recommended:
                visible, sorted first, out of the way of your own folders)
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name={`${base}-system`}
                className="mt-1"
                checked={systemChoice === "custom"}
                onChange={() => chooseSystemDir(draft.systemDir || "Brain/")}
              />
              <span>Another folder</span>
            </label>
            {systemChoice === "custom" && (
              <Field
                id={`${base}-systemdir`}
                label="Folder name"
                value={draft.systemDir}
                onChange={chooseSystemDir}
                issue={issues.systemDir}
                hint="A folder that does not start with a dot (Obsidian hides those)."
              />
            )}
            {envLocked && (
              <p className="text-xs text-orange-dark" data-testid="layout-env">
                Set by your host&apos;s {state.envVariable} variable (
                <code className="font-mono">{state.envSystemDir || "/"}</code>): change it there.
              </p>
            )}
          </fieldset>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              id={`${base}-daily`}
              label="Daily notes folder"
              value={draft.dailyDir}
              onChange={(v) => setDraft({ ...draft, dailyDir: v })}
              disabled={off}
              issue={issues.dailyDir}
              hint="Today's note (YYYY-MM-DD.md) for every AI client and skill."
            />
            <Field
              id={`${base}-articles`}
              label="Saved articles folder"
              value={draft.articlesDir}
              onChange={(v) => setDraft({ ...draft, articlesDir: v })}
              disabled={off}
              issue={issues.articlesDir}
              hint="Where save_article puts web pages."
            />
          </div>

          <button
            type="button"
            className="text-xs text-accent-ink underline"
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            {more ? "Fewer folders" : "More folders"}
          </button>
          {more && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field
                id={`${base}-memory`}
                label="Memory folder"
                value={draft.memoryDir}
                onChange={(v) => setDraft({ ...draft, memoryDir: v })}
                disabled={off}
                issue={issues.memoryDir}
              />
              <Field
                id={`${base}-agents`}
                label="Agents folder"
                value={draft.agentsDir}
                onChange={(v) => setDraft({ ...draft, agentsDir: v })}
                disabled={off}
                issue={issues.agentsDir}
              />
              <Field
                id={`${base}-context`}
                label="Profile note"
                value={draft.contextPath}
                onChange={(v) => setDraft({ ...draft, contextPath: v })}
                disabled={off}
                issue={issues.contextPath}
              />
            </div>
          )}

          {systemChanged && (
            <div className="space-y-1 text-sm">
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={moveDaily}
                  disabled={proposed.dailyDir === current.dailyDir}
                  onChange={(e) => setMoveDaily(e.target.checked)}
                />
                <span>
                  Also move the existing daily notes to the new folder (they are your own notes:
                  left where they are unless you tick this)
                </span>
              </label>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={moveArticles}
                  disabled={proposed.articlesDir === current.articlesDir}
                  onChange={(e) => setMoveArticles(e.target.checked)}
                />
                <span>Also move the saved articles</span>
              </label>
            </div>
          )}

          <div className="rounded-md border border-border bg-bg-muted p-3 text-xs text-text-dim space-y-1">
            <p className="font-semibold text-text">Before reorganizing, if you use Obsidian</p>
            <p>
              Commit or push the changes you made in Obsidian first (Obsidian Git, or let Google
              Drive for desktop finish syncing): the move renames folders, and Obsidian then pulls
              the renames. <code className="font-mono">[[note]]</code> links keep working; links
              written with a folder path need updating.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            {systemChanged ? (
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={off || !check.ok}
                onClick={() =>
                  // fire-and-forget OK: progress and errors are shown in this section.
                  void act("plan", {
                    layout: check.ok ? check.layout : proposed,
                    moveDaily,
                    moveArticles,
                  })
                }
              >
                {busy === "plan" ? "Checking…" : "Check the plan"}
              </button>
            ) : (
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={off || !check.ok || !userChanged}
                onClick={() => void act("save", { layout: check.ok ? check.layout : proposed })}
              >
                {busy === "save" ? "Saving…" : "Save"}
              </button>
            )}
            {(systemChanged || userChanged) && (
              <button
                type="button"
                className={BTN}
                disabled={off}
                onClick={() => setDraft(draftOf(current))}
              >
                Reset
              </button>
            )}
          </div>
          {userChanged && !systemChanged && (
            <p className="text-xs text-text-muted">
              Nothing moves: new daily notes and articles go to the new folders, existing ones stay
              where they are.
            </p>
          )}
        </form>
      )}

      {job?.phase === "ready" && (
        <div className="space-y-3 rounded-md border border-border p-3">
          <h3 className="text-sm font-semibold">
            {job.kind === "rollback"
              ? "Plan: undo the last reorganization"
              : "Plan (nothing moved yet)"}
          </h3>
          <Plan job={job} />
          {(job.report.exposures?.length ?? 0) > 0 && (
            <div
              className="rounded-md border border-red/40 p-3 text-sm space-y-2"
              data-testid="layout-exposures"
            >
              <p className="font-semibold text-red">
                These folders would contain a reserved folder of the new layout: the client could
                read your memory or another agent&apos;s notes by path.
              </p>
              <ul className="list-disc pl-5 text-xs space-y-0.5">
                {job.report.exposures!.map((x) => (
                  <li key={`${x.kind}-${x.id}-${x.field}-${x.folder}`} className="break-words">
                    {x.kind === "profile" ? "Profile" : "Client"} “{x.name}” (
                    {x.field === "vaultWrite" ? "writes" : "reads"}):{" "}
                    <code className="font-mono">{x.folder}</code> contains{" "}
                    <code className="font-mono">{x.exposes}</code>
                  </li>
                ))}
              </ul>
              <label className="flex items-start gap-2 text-xs">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={confirmExposures}
                  onChange={(e) => setConfirmExposures(e.target.checked)}
                />
                <span>
                  I understand (or narrow these folders in Profiles first, then check the plan
                  again)
                </span>
              </label>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={BTN_PRIMARY}
              disabled={
                off ||
                job.report.conflicts.length > 0 ||
                ((job.report.exposures?.length ?? 0) > 0 && !confirmExposures)
              }
              onClick={() => void act("start", { confirmExposures })}
            >
              {busy === "start" ? "Starting…" : job.kind === "rollback" ? "Undo" : "Reorganize"}
            </button>
            <button type="button" className={BTN} disabled={off} onClick={() => void act("cancel")}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {running_ && job && (
        <div className="space-y-2">
          <Progress job={job} />
          {job.error && (
            <p className="text-xs text-red" role="alert">
              {job.error}
            </p>
          )}
          {job.phase === "move" && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={BTN}
                disabled={busy !== null}
                onClick={() => void keepGoing()}
              >
                Continue
              </button>
              {(job.retry?.length ?? 0) > 0 && (
                <button
                  type="button"
                  className={BTN}
                  disabled={busy !== null}
                  onClick={() => void act("skip-failed")}
                >
                  Skip {plural(job.retry!.length, "note")} (leave where they are)
                </button>
              )}
              {job.kind !== "cancel" && (
                <button
                  type="button"
                  className={BTN}
                  disabled={busy !== null}
                  onClick={() => void act("cancel")}
                >
                  Stop and move back
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {job?.phase === "done" && (
        <div className="space-y-2 rounded-md border border-green/50 p-3" role="status">
          <p className="text-sm">
            {job.kind === "cancel"
              ? "Stopped: the notes are back where they were."
              : `Done: ${plural(job.progress.moved + job.progress.already, "file")} in the new folders${
                  job.commits.length ? ` (${plural(job.commits.length, "commit")})` : ""
                }.`}
          </p>
          <button type="button" className={BTN} onClick={() => void act("close")}>
            Close
          </button>
        </div>
      )}

      {state.undo && !running_ && job?.phase !== "ready" && job?.phase !== "done" && undoUntil && (
        <p className="text-xs text-text-dim">
          Changed your mind? You can undo the last reorganization until{" "}
          {undoUntil.toLocaleDateString()}.{" "}
          <button
            type="button"
            className="text-accent-ink underline"
            disabled={off}
            onClick={() => void act("undo-plan")}
          >
            Check the undo plan
          </button>
        </p>
      )}
    </section>
  );
}
