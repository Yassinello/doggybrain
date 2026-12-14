"use client";

/**
 * Profile editor → "Save skills without asking" (MCP-06,
 * docs/specs/mcp-first-cdc.md §4).
 *
 * Off by default. On: `skill_save` from a client of this profile applies at
 * once, without a confirmation — still with a new version, an Activity
 * event and the undo call in the answer. Never for an Asks first profile
 * (shown locked). Changed only here, in the owner's browser (the profile
 * PATCH is a browser-session write): an AI client cannot turn it on.
 *
 * Self-contained like ProfileApprovalChannel: reads the profile and saves
 * the change at once with its own PATCH.
 */
import { useEffect, useId, useState } from "react";
import { api, profileUrl, type ProfileMode } from "./profile-editor/api";

interface Loaded {
  profile: { saveSkillsDirectly?: boolean | undefined; mode: ProfileMode };
}

export function ProfileSaveSkills({ profileId, mode }: { profileId: string; mode: ProfileMode }) {
  const id = useId();
  const [value, setValue] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const locked = mode === "assist";

  useEffect(() => {
    let live = true;
    api<Loaded>(profileUrl(profileId))
      .then((d) => {
        if (live) setValue(d.profile.saveSkillsDirectly === true);
      })
      .catch(() => {
        if (live) setValue(false);
      });
    return () => {
      live = false;
    };
  }, [profileId, mode]);

  async function toggle(next: boolean) {
    if (locked || saving) return;
    const before = value;
    setValue(next);
    setSaving(true);
    setStatus(null);
    try {
      await api(profileUrl(profileId), {
        method: "PATCH",
        body: { saveSkillsDirectly: next ? true : null },
      });
      setStatus({ ok: true, text: "Saved." });
    } catch (err) {
      setValue(before);
      setStatus({ ok: false, text: err instanceof Error ? err.message : "Could not save." });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} data-testid="save-skills-directly">
      <h2 id={`${id}-title`} className="text-[19px] font-bold tracking-[-0.02em] text-text">
        Skills
      </h2>
      {locked ? (
        <p className="mt-1 rounded-lg border border-border bg-bg-muted px-3 py-2 text-sm text-text">
          An Asks first profile never saves skills without asking: its skills wait for you in
          Doggybrain → Inbox.
        </p>
      ) : (
        <label className="mt-2 flex min-w-0 items-start gap-2 text-sm text-text">
          <input
            type="checkbox"
            className="mt-1 accent-[var(--color-accent)]"
            checked={value === true}
            disabled={value === null || saving}
            onChange={(e) => void toggle(e.target.checked)}
          />
          <span className="min-w-0">
            <span className="font-medium">Save skills without asking</span>
            <span className="block text-text-dim">
              Off: you confirm each skill an AI client saves, in the conversation or through a link.
              On: it is saved at once. Every save still keeps the previous version, shows in
              Activity, and the AI is told how to undo it.
            </span>
          </span>
        </label>
      )}
      {status && (
        <p
          role={status.ok ? "status" : "alert"}
          className={`mt-2 text-sm ${status.ok ? "text-green" : "text-red"}`}
        >
          {status.text}
        </p>
      )}
    </section>
  );
}
