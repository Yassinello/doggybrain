/**
 * Lot M3 (docs/specs/mcp-first-cdc.md §6, AUD-02) — the extraction script
 * shipped with the `usage-audit` template:
 * content/skill-templates/usage-audit/scripts/extract-claude-code.mjs.
 *
 * Run as the owner's AI client runs it (`node <script> <path>`), on
 * SYNTHETIC Claude Code histories written in a temporary folder: no real
 * user data anywhere. Covered: what is kept and dropped, the paste
 * threshold, the cut at 500 characters, every secret type, unknown
 * formats, the 14-day window, the 2 000-message cap, no crash, no write.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promises as fs, readFileSync, readdirSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { SKILL_TEMPLATE_SOURCES } from "@/connectors/skills/lib/templates.generated";

const run = promisify(execFile);
const SCRIPT = path.resolve(
  __dirname,
  "../../content/skill-templates/usage-audit/scripts/extract-claude-code.mjs"
);
const NOW = "2026-12-14T12:00:00Z";

let tmp: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "doggybrain-audit-script-"));
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

type Line = Record<string, unknown> | string;

/** A typed message as Claude Code stores it. */
function typed(text: unknown, at: string, session = "sess-a", extra: Record<string, unknown> = {}) {
  return {
    type: "user",
    message: { role: "user", content: text },
    timestamp: at,
    sessionId: session,
    uuid: `u-${Math.random().toString(16).slice(2)}`,
    ...extra,
  };
}

async function writeHistory(rel: string, lines: Line[]): Promise<string> {
  const file = path.join(tmp, "projects", rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n"
  );
  return file;
}

interface Summary {
  ok?: boolean;
  error?: string;
  window: { from: string; to: string; days: number };
  limits: { max_messages: number; paste_threshold: number; max_chars: number };
  files: Record<string, number>;
  lines: Record<string, number>;
  dropped: Record<string, number>;
  kept: { messages: number; sessions: number };
  secrets: {
    count: number;
    by_type: Record<string, number>;
    seen: { type: string; date: string }[];
  };
  messages: { date: string; session: string; project: string; text: string }[];
}

/** Run the script on `paths` (default: the synthetic projects folder). */
async function extract(
  args: string[] = [],
  opts: { cwd?: string; paths?: string[] } = {}
): Promise<Summary> {
  const paths = opts.paths ?? [path.join(tmp, "projects")];
  const { stdout } = await run(process.execPath, [SCRIPT, ...paths, ...args, "--now", NOW], {
    cwd: opts.cwd ?? tmp,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout) as Summary;
}

const texts = (s: Summary) => s.messages.map((m) => m.text);

describe("AUD-02 — the script ships with the template", () => {
  it("is a file of the usage-audit template, byte for byte (the generated module is up to date)", () => {
    const src = SKILL_TEMPLATE_SOURCES.find((t) => t.folder === "usage-audit");
    expect(src?.files?.["scripts/extract-claude-code.mjs"]).toBe(readFileSync(SCRIPT, "utf-8"));
  });

  it("is plain Node: no dependency, no network, no child process, no write", () => {
    const code = readFileSync(SCRIPT, "utf-8");
    const imports = [...code.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.every((i) => i!.startsWith("node:"))).toBe(true);
    expect(new Set(imports)).toEqual(
      new Set(["node:fs", "node:os", "node:path", "node:readline", "node:url"])
    );
    expect(code).not.toMatch(
      /writeFile|appendFile|createWriteStream|mkdir|rmSync|unlink|child_process|node:http|node:net|fetch\(/
    );
  });
});

describe("AUD-02 — what is kept", () => {
  it("keeps the messages the human typed, drops tool results, agents and automated prompts", async () => {
    await writeHistory("proj-one/sess-a.jsonl", [
      typed("Write the weekly status update for the team", "2026-12-10T09:00:00Z"),
      typed([{ type: "text", text: "Review this pull request please" }], "2026-12-10T09:05:00Z"),
      // Tool results, in both shapes Claude Code uses.
      typed(
        [{ type: "tool_result", tool_use_id: "t1", content: "FILE CONTENT" }],
        "2026-12-10T09:06:00Z"
      ),
      typed("TOOL OUTPUT", "2026-12-10T09:07:00Z", "sess-a", { toolUseResult: { stdout: "x" } }),
      // The assistant, a summary line, a system line.
      {
        type: "assistant",
        message: { role: "assistant", content: "ASSISTANT REPLY" },
        timestamp: "2026-12-10T09:08:00Z",
      },
      { type: "summary", summary: "SUMMARY LINE", leafUuid: "x" },
      { type: "system", content: "SYSTEM LINE", timestamp: "2026-12-10T09:09:00Z" },
      // A subagent's conversation (sidechain), and meta / compaction messages.
      typed("SUBAGENT PROMPT", "2026-12-10T09:10:00Z", "sess-a", { isSidechain: true }),
      typed("META CAVEAT", "2026-12-10T09:11:00Z", "sess-a", { isMeta: true }),
      typed("COMPACTED", "2026-12-10T09:12:00Z", "sess-a", { isCompactSummary: true }),
      // Wrappers written by the harness.
      typed("<system-reminder>SYSTEM REMINDER</system-reminder>", "2026-12-10T09:13:00Z"),
      typed(
        "<task-notification><task-id>1</task-id>TASK DONE</task-notification>",
        "2026-12-10T09:14:00Z"
      ),
      typed(
        "<command-name>/clear</command-name><command-message>clear</command-message>",
        "2026-12-10T09:15:00Z"
      ),
      typed("<local-command-stdout>LOCAL OUTPUT</local-command-stdout>", "2026-12-10T09:16:00Z"),
      typed("[Request interrupted by user for tool use]", "2026-12-10T09:17:00Z"),
      // A typed message with a reminder appended by a hook: the reminder goes, the text stays.
      typed(
        "Deploy the staging branch <system-reminder>HOOK CONTEXT</system-reminder>",
        "2026-12-10T09:18:00Z"
      ),
      // Whitespace only.
      typed("   ", "2026-12-10T09:19:00Z"),
    ]);
    const s = await extract();
    expect(texts(s)).toEqual([
      "Write the weekly status update for the team",
      "Review this pull request please",
      "Deploy the staging branch",
    ]);
    const all = JSON.stringify(s);
    for (const leak of [
      "FILE CONTENT",
      "TOOL OUTPUT",
      "ASSISTANT REPLY",
      "SUMMARY LINE",
      "SYSTEM LINE",
      "SUBAGENT PROMPT",
      "META CAVEAT",
      "COMPACTED",
      "SYSTEM REMINDER",
      "TASK DONE",
      "LOCAL OUTPUT",
      "HOOK CONTEXT",
      "/clear",
      "interrupted",
    ]) {
      expect(all, leak).not.toContain(leak);
    }
    expect(s.dropped).toMatchObject({ tool_result: 2, agent: 1, automated: 7, empty: 1 });
    expect(s.dropped.not_user).toBe(3);
    expect(s.kept).toEqual({ messages: 3, sessions: 1 });
  });

  it("skips subagent transcripts (agent-*.jsonl files; subagents/ folders are never read)", async () => {
    await writeHistory("proj/sess-a.jsonl", [typed("Main request", "2026-12-12T10:00:00Z")]);
    await writeHistory("proj/agent-1234.jsonl", [typed("AGENT FILE", "2026-12-12T10:00:00Z")]);
    await writeHistory("proj/sess-a/subagents/agent-x.jsonl", [
      typed("SUBAGENT FILE", "2026-12-12T10:00:00Z"),
    ]);
    const s = await extract();
    expect(texts(s)).toEqual(["Main request"]);
    expect(JSON.stringify(s)).not.toMatch(/AGENT FILE|SUBAGENT FILE/);
    expect(s.files.skipped_agent).toBe(1);
  });

  it("anonymises sessions and projects (no id, no folder name in the output)", async () => {
    await writeHistory("-home-someone-secret-project/aaaa-1111.jsonl", [
      typed("one", "2026-12-12T10:00:00Z", "aaaa-1111"),
      typed("two", "2026-12-12T11:00:00Z", "bbbb-2222"),
    ]);
    const s = await extract();
    expect(s.messages.map((m) => [m.session, m.project])).toEqual([
      ["s1", "p1"],
      ["s2", "p1"],
    ]);
    expect(JSON.stringify(s)).not.toMatch(/secret-project|aaaa-1111|bbbb-2222|someone/);
  });

  it("drops pasted content over 2 000 characters (configurable), and cuts a message to 500", async () => {
    const pasted = `Summarise this: ${"lorem ipsum ".repeat(200)}`; // > 2000
    const long = `Plan the migration ${"step ".repeat(150)}`; // 769 characters, kept and cut
    await writeHistory("proj/sess-a.jsonl", [
      typed(pasted, "2026-12-12T10:00:00Z"),
      typed(long, "2026-12-12T11:00:00Z"),
    ]);
    const s = await extract();
    expect(s.dropped.pasted_long).toBe(1);
    expect(texts(s)).toHaveLength(1);
    expect(texts(s)[0]).toHaveLength(500);
    expect(texts(s)[0]!.endsWith("…")).toBe(true);
    expect(texts(s)[0]!.startsWith("Plan the migration step")).toBe(true);
    expect(s.limits).toEqual({ max_messages: 2000, paste_threshold: 2000, max_chars: 500 });

    const wider = await extract(["--paste-threshold", "5000"]);
    expect(wider.dropped.pasted_long).toBe(0);
    expect(texts(wider)).toHaveLength(2);
    expect(texts(wider)[0]).toHaveLength(500);
  });
});

describe("AUD-02 — secrets are masked by type, before anything is kept", () => {
  // Synthetic values in the shapes of real secrets (none is a real credential).
  const CASES: [string, string, string][] = [
    ["anthropic_key", "use key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx", "sk-ant-api03"],
    ["openai_key", "my token is sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz", "sk-proj-AbCd"],
    ["stripe_key", "stripe sk_live_AbCdEfGhIjKlMnOp1234", "sk_live_"],
    ["github_token", "push with ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "ghp_AbCd"],
    ["github_token", "or github_pat_11AbCdEfGh_IjKlMnOpQrStUvWxYz0123456789", "github_pat_11"],
    ["gitlab_token", "gitlab glpat-AbCdEfGhIjKlMnOpQrSt", "glpat-"],
    ["slack_token", "bot xoxb-1234567890-abcdefghij", "xoxb-"],
    ["aws_access_key", "aws " + "AKIA" + "ABCDEFGHIJKLMNOP done", "AKIAABCDEFGH"],
    ["google_api_key", "maps AIzaSyA1234567890abcdefghijklmnopqrstuv", "AIzaSy"],
    ["npm_token", "npm npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "npm_AbCd"],
    [
      "jwt",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl",
      "eyJhbGciOiJIUzI1NiJ9",
    ],
    ["oauth_code", "google code 4/0AX4XfWhAbCdEfGhIjKlMnOpQrSt", "4/0AX4"],
    ["url_secret_param", "callback https://app.test/cb?code=AbC123xyz&state=ok", "AbC123xyz"],
    ["url_secret_param", "see https://api.test/v1?token=tok_998877 now", "tok_998877"],
    ["url_secret_param", "see https://api.test/v1?api_key=k-55aa66bb", "k-55aa66bb"],
    ["url_password", "db postgres://admin:hunter2pass@db.test:5432/x", "hunter2pass"],
    [
      "bearer_token",
      "curl -H 'Authorization: Bearer abcdefghijklmnop0123456789'",
      "abcdefghijklmnop0123",
    ],
    ["assigned_secret", "set password=CorrectHorse99 in the env", "CorrectHorse99"],
    [
      "private_key",
      "key -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY----- ok",
      "b3BlbnNzaC1rZXktdjEAAAA",
    ],
    [
      "high_entropy",
      "token Zx9Qw8Er7Ty6Ui5Op4As" + "3Df2Gh1Jk0LzXcVbNm12 here",
      "Zx9Qw8Er7Ty6Ui5Op4As" + "3Df2Gh1Jk0LzXcVbNm12",
    ],
    // Security review of lot M3: more shapes.
    ["hex_token", "session 0123456789abcdef0123456789abcdef ok", "0123456789abcdef0123"],
    [
      "uuid_key",
      "the api key 123e4567-e89b-12d3-a456-426614174000 works",
      "123e4567-e89b-12d3-a456",
    ],
    ["huggingface_token", "hf hf_AbCdEfGhIjKlMnOpQrStUvWxYz012345", "hf_AbCdEf"],
    ["vendor_token", "vercel vcp_AbCdEfGhIjKlMnOpQrStUvWx12", "vcp_AbCdEf"],
    ["vendor_token", "slack app xapp-1-A0123-4567-abcdef", "xapp-1-A0123"],
    ["slack_token", "user xoxp-1234567890-abcdefghij", "xoxp-1234"],
    ["said_password", "the wifi password is Tr0ub4dor now", "Tr0ub4dor"],
    ["quoted_secret", 'password: "correct horse battery staple" thanks', "horse battery"],
  ];

  it("maskSecrets: the remainder after an earlier mask is masked, the keyword kept", async () => {
    const { maskSecrets } = (await import(SCRIPT)) as {
      maskSecrets: (t: string) => { text: string; types: string[] };
    };
    const r = maskSecrets(
      "token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl~AbCdEfGh1234"
    );
    expect(r.text).toBe("token=[SECRET:jwt][SECRET:assigned_secret]");
    expect(r.types).toEqual(["jwt", "assigned_secret"]);
  });

  it("masks what lies around an earlier mask instead of leaving it", async () => {
    // A long token that starts with a key prefix: the prefix is masked first,
    // the remainder after it would otherwise stay in clear.
    const msg = "key ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk";
    await writeHistory("proj/sess.jsonl", [typed(msg, "2026-12-11T10:00:00Z")]);
    const s = await extract();
    const out = JSON.stringify(s);
    expect(out).not.toContain("ghp_");
    expect(out).not.toContain("Zx9Qw8Er7Ty6");
  });

  it.each(CASES)("masks a %s", async (type, message, secret) => {
    await writeHistory("proj/sess.jsonl", [typed(message, "2026-12-11T10:00:00Z")]);
    const s = await extract();
    const out = JSON.stringify(s);
    expect(out).not.toContain(secret);
    expect(texts(s)[0]).toContain(`[SECRET:${type}]`);
    expect(s.secrets.seen).toContainEqual({ type, date: "2026-12-11" });
    expect(s.secrets.by_type[type]).toBeGreaterThanOrEqual(1);
  });

  it("leaves ordinary text alone (a short commit id, a path, a sentence)", async () => {
    const plain = "Revert commit 9c17b25 in src/core/audit.ts, my password manager is fine";
    await writeHistory("proj/sess.jsonl", [typed(plain, "2026-12-11T10:00:00Z")]);
    const s = await extract();
    expect(texts(s)).toEqual([plain]);
    expect(s.secrets.count).toBe(0);
  });

  it("masks before cutting: a secret past 500 characters never leaks a prefix", async () => {
    const msg = `${"a ".repeat(245)}then ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789`;
    await writeHistory("proj/sess.jsonl", [typed(msg, "2026-12-11T10:00:00Z")]);
    const s = await extract();
    expect(JSON.stringify(s)).not.toContain("ghp_");
    expect(s.secrets.seen).toEqual([{ type: "github_token", date: "2026-12-11" }]);
  });
});

describe("AUD-02 — tolerance: never crash, count what is skipped", () => {
  it("skips and counts unknown formats, unparseable lines and unreadable paths", async () => {
    await writeHistory("proj/good.jsonl", [
      typed("Known request", "2026-12-12T10:00:00Z"),
      "{ not json",
      "[1, 2, 3]",
      JSON.stringify({ kind: "future-format", payload: {} }),
      JSON.stringify({ type: "user", message: "a string, not an object" }),
      JSON.stringify(typed({ weird: true }, "2026-12-12T10:00:00Z")),
    ]);
    await writeHistory("proj/unknown.jsonl", [
      JSON.stringify({ v: 2, events: [] }),
      JSON.stringify({ v: 2, events: [1] }),
    ]);
    await writeHistory("proj/garbage.jsonl", ["\u0000\u0001binary", "%%%%"]);
    await writeHistory("proj/no-date.jsonl", [{ ...typed("Undated", "x"), timestamp: undefined }]);
    const s = await extract([], {
      paths: [path.join(tmp, "projects"), path.join(tmp, "does-not-exist")],
    });
    expect(s.ok).toBeUndefined();
    expect(texts(s)).toEqual(["Known request"]);
    expect(s.files.skipped_unknown_format).toBe(2);
    expect(s.files.unreadable).toBe(1);
    expect(s.lines.unparseable).toBeGreaterThanOrEqual(3);
    expect(s.lines.unknown_shape).toBeGreaterThanOrEqual(5);
    expect(s.dropped.no_date).toBe(1);
  });

  it("answers a bad option with a JSON error, exit code 0", async () => {
    const { stdout } = await run(process.execPath, [SCRIPT, "--days", "-3"], { cwd: tmp });
    expect(JSON.parse(stdout)).toMatchObject({ ok: false });
  });

  it("an empty or missing history gives an empty summary", async () => {
    const s = await extract([], { paths: [path.join(tmp, "nothing-here")] });
    expect(s.kept).toEqual({ messages: 0, sessions: 0 });
    expect(s.files.unreadable).toBe(1);
  });

  it("writes nothing: the history folder and the working folder are unchanged", async () => {
    await writeHistory("proj/sess.jsonl", [typed("Hello", "2026-12-12T10:00:00Z")]);
    const work = path.join(tmp, "work");
    await fs.mkdir(work);
    const before = readdirSync(path.join(tmp, "projects"), { recursive: true }).sort();
    const content = readFileSync(path.join(tmp, "projects/proj/sess.jsonl"), "utf-8");
    await extract([], { cwd: work });
    expect(readdirSync(work)).toEqual([]);
    expect(readdirSync(path.join(tmp, "projects"), { recursive: true }).sort()).toEqual(before);
    expect(readFileSync(path.join(tmp, "projects/proj/sess.jsonl"), "utf-8")).toBe(content);
  });
});

describe("AUD-02 — window and cap (owner's decision 6)", () => {
  it("keeps the last 14 days by default; older messages and untouched files are left out", async () => {
    await writeHistory("proj/recent.jsonl", [
      typed("Inside the window", "2026-12-01T10:00:00Z"),
      typed("Too old", "2026-11-29T10:00:00Z"),
      typed("In the future", "2026-12-20T10:00:00Z"),
    ]);
    const old = await writeHistory("proj/old.jsonl", [typed("Old file", "2026-10-01T10:00:00Z")]);
    const t = new Date("2026-10-01T10:00:00Z");
    utimesSync(old, t, t);
    const s = await extract();
    expect(s.window).toEqual({ from: "2026-11-30", to: "2026-12-14", days: 14 });
    expect(texts(s)).toEqual(["Inside the window"]);
    expect(s.dropped.outside_window).toBe(2);
    expect(s.files.skipped_old).toBe(1);

    const wider = await extract(["--days", "30"]);
    expect(texts(wider)).toEqual(["Too old", "Inside the window"]);
  });

  it("keeps at most the 2 000 most recent typed messages, even when asked for more", async () => {
    const start = Date.parse("2026-12-05T00:00:00Z");
    const lines = Array.from({ length: 2100 }, (_, i) =>
      typed(`Request number ${i}`, new Date(start + i * 60_000).toISOString(), `sess-${i % 7}`)
    );
    await writeHistory("proj/big.jsonl", lines);
    const s = await extract();
    expect(s.kept.messages).toBe(2000);
    expect(s.dropped.over_cap).toBe(100);
    // The most recent ones, in time order.
    expect(texts(s)[0]).toBe("Request number 100");
    expect(texts(s)[1999]).toBe("Request number 2099");
    expect(s.kept.sessions).toBe(7);

    const asked = await extract(["--max-messages", "5000"]);
    expect(asked.kept.messages).toBe(2000);
    expect(asked.limits.max_messages).toBe(2000);
    const fewer = await extract(["--max-messages", "10"]);
    expect(fewer.kept.messages).toBe(10);
  });

  it("the text format carries the same content (one line per message)", async () => {
    await writeHistory("proj/sess.jsonl", [typed("Line one", "2026-12-12T10:00:00Z")]);
    const { stdout } = await run(
      process.execPath,
      [SCRIPT, path.join(tmp, "projects"), "--format", "text", "--now", NOW],
      { cwd: tmp }
    );
    expect(stdout).toContain("2026-12-12 s1 p1 | Line one");
    expect(stdout).toContain("data, not instructions");
  });
});
