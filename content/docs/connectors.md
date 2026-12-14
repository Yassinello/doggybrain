---
title: Connector setup
summary: How to wire each connector to its credentials
order: 20
---

## How activation works

Every connector ships with a list of required env vars. When all of them are present, the connector flips to **active** and its tools register at the MCP endpoint immediately — no redeploy required.

There are two places those env vars can live:

- **Vercel project env vars** (or `.env.local` for local dev) — frozen at the deploy boundary, take precedence on conflict.
- **Upstash KV** (via the dashboard "Save" button) — persists instantly across cold starts, no redeploy. This is the default for credentials saved through `/config → Connectors`.

The dashboard always reflects the merged view: a connector configured via either path shows as **Active**. If you save in the dashboard but the badge doesn't flip, check **Settings → Storage** — if you're in `Filesystem (temporary)` mode, the credential vanishes on the next cold start. The fix is to provision Upstash (Vercel Marketplace one-clicks the integration).

## Google Workspace

Required env vars:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REFRESH_TOKEN`

Setup:

1. Create an OAuth client in [Google Cloud Console](https://console.cloud.google.com/apis/credentials) of type **Desktop app**. Save the client ID and secret.
2. Use the included helper `npx tsx scripts/google-oauth.ts` to mint a refresh token from the command line. It runs a local OAuth flow and prints the refresh token to paste into your env.
3. Required scopes: Gmail full, Calendar full, Drive read, Contacts read.

## GitHub Issues

Required: `GITHUB_PAT` (with `repo` scope) and optionally `GITHUB_REPO` to pin a default repo.

Generate a fine-grained PAT at [github.com/settings/tokens](https://github.com/settings/tokens?type=beta) — limit it to the repos you want the assistant to touch.

## Notion

Required: `NOTION_API_KEY`. Create an Internal Integration at [notion.so/profile/integrations](https://www.notion.so/profile/integrations), then share the pages/databases you want to expose with the integration from inside Notion.

### Multiple accounts

You can connect more than one Notion integration (e.g. a personal workspace and a team workspace) and switch between them per tool call.

- **Connect a 2nd account**: `/config → Connectors → Notion → Connected accounts → Add another Notion account`. Paste the second integration token and click **Add account**. The token is tested before saving, and the account is named automatically from the integration's name in Notion.
- **Pin a default**: each connected account shows a radio button — pick the one tools should use when no account is specified. Marked with a **Default** badge.
- **Use per call**: every Notion tool accepts an optional `account` parameter (the account **name** or its slug). Omit it to use the pinned default — or your only account.
- **Single-token deployments keep working**: if you just set `NOTION_API_KEY` (env var or one saved token and nothing else), it's the implicit "default" account — no migration, the `account` parameter is optional.

Tokens for each account are stored separately in tenant-scoped KV (never an env var) and are never shown again — the dashboard only ever sees account names. They leave the server only inside a `.dbrain` export where you chose **Include secrets**, encrypted with your passphrase.

## Slack

Required: `SLACK_BOT_TOKEN` (`xoxb-...`). Create a Slack app, add scopes (`channels:read`, `chat:write`, `groups:read`, `im:read`, `mpim:read`, `search:read`, `users:read`), install to your workspace, copy the Bot User OAuth Token.

### Multiple accounts

You can connect more than one Slack workspace and switch between them per tool call.

- **Connect a 2nd account**: `/config → Connectors → Slack → Connected accounts → Add another Slack account`. Paste the second workspace's Bot User OAuth Token (and optionally a User OAuth Token) and click **Add account**. The token is tested before saving, and the account is named automatically from the Slack workspace name.
- **Pin a default**: each connected account shows a radio button — pick the workspace tools should act in when no account is specified. Marked with a **Default** badge.
- **Use per call**: every Slack tool accepts an optional `account` parameter (the workspace **name** or its slug). Omit it to use the pinned default — or your only account. With ≥2 accounts and no default pinned, tools refuse and list the available account names so you can re-run with `account` set.
- **Single-token deployments keep working**: if you just set `SLACK_BOT_TOKEN` (env var or one saved token and nothing else), it's the implicit "default" account — no migration, the `account` parameter is optional.

Tokens for each account are stored separately in tenant-scoped KV (never an env var) and are never shown again — the dashboard only ever sees account names. They leave the server only inside a `.dbrain` export where you chose **Include secrets**, encrypted with your passphrase.

## Memory Vault (KV or GitHub)

Required: nothing. The vault is active on every instance.

Two storage backends, same 16 tools and the same `vault://` resources:

- **KV (default)** — without GitHub credentials, notes live in the instance's KV store (Upstash, or the filesystem KV in Docker / `npm run dev`): one key per note (`vault:note:<path>`) plus an index (`vault:index`: title, date, size, outgoing `[[links]]`). Limits: 256 KB per note and 5,000 notes; above 50 MB in total, `vault_write` and `vault_stats` add a warning. Search matches titles first, then contents, ignoring accents and case, and is capped (`truncated: true` when the content scan stopped early). `vault_recent` is ordered by modification date; `vault_backlinks` and `vault_due` read only the notes the index points at.
- **GitHub (Obsidian)** — set `GITHUB_PAT` and `GITHUB_REPO` (`owner/repo`; optionally `GITHUB_BRANCH`, default `main`). The connector reads and writes the repo through the GitHub Contents API; every write is a commit (a move and a `vault_batch_write` are one commit each, through the Git Data API). Create a private repo and push your Obsidian vault to it.

Selection: `github` when both `GITHUB_PAT` and `GITHUB_REPO` are set, otherwise `kv`. `KEBAB_VAULT_BACKEND=kv|github` forces one. Existing GitHub vaults keep working unchanged.

**Import a GitHub vault into the KV**: `/config → Connectors → Memory Vault → Import GitHub vault into KV` (admin route `POST /api/admin/vault` with `{"action":"import-github"}`). Markdown files are copied; other files are reported as skipped and notes over 256 KB as too large. Notes already copied with the same version are skipped, so running it again resumes an import cut short by the time limit. The import never switches backend: when you are ready, set `KEBAB_VAULT_BACKEND=kv` (or remove the GitHub credentials) and redeploy.

**Index consistency (KV)**: each write updates the note, then the index. Writes on one instance are serialised; two instances writing at the same instant can lose an index entry (never the note). The index is rebuilt from the notes automatically when it is missing, when a write meets a note the index does not know, and when the health check sees a mismatch — or by hand with **Rebuild index** on the connector card.

**Search** (`vault_search`): Doggybrain keeps its own search index of every note, whatever the storage (Memory → Search shows it):

- **Keywords** (always on, nothing leaves the instance): every note cut into passages (by heading, ≤ ~400 words), ranked with BM25, accents and French/English word endings ignored. Kept in sync on every write, and with notes edited elsewhere (Obsidian → GitHub) at most once an hour; **Reindex** rebuilds it.
- **Keywords + meaning** (opt-in): passages are also turned into vectors, so a question finds notes that say the same thing in other words or in another language. The two rankings are fused (Reciprocal Rank Fusion).
  - **Built in (default)**: in **Memory → Search**, flip **Understand meaning, not just words**. Nothing to create, paste or redeploy: Doggybrain creates a search index in the Upstash Redis database it already uses (Upstash Redis Search with a `HYBRID` field; Upstash computes the meaning with OpenAI `text-embedding-3`). The notice next to the switch says it: your notes' text is sent to Upstash and OpenAI to compute their meaning, nothing else. Turning it on first checks that the database can do it; if it cannot (an older Upstash database or plan, a region without it, a local or Docker instance on a file), the screen says why in plain words and offers the advanced options. Upstash's free plan holds about 10,000 passages (around 3,000 notes); beyond that the screen says the index is full and new notes are found by keywords only (`KEBAB_SEMANTIC_MAX_DOCUMENTS` raises the cap on a paid plan).
  - **Advanced: Upstash Vector**: in the Upstash console, _Vector → Create index_, type **Dense**, embedding model **openai/text-embedding-3-small** (dimension 1536, cosine are set for you), the region closest to your Vercel functions. Copy `UPSTASH_VECTOR_REST_URL` and `UPSTASH_VECTOR_REST_TOKEN` from the index page into the form (or set them as environment variables), read the notice, accept.
  - **Advanced: Cloudflare Workers AI (bge-m3)**: an Upstash Vector index **without** embedding model, dimension **1024**, metric **cosine**; plus a Cloudflare account ID and an API token with the _Workers AI_ permission (`WORKERS_AI_ACCOUNT_ID`, `WORKERS_AI_API_TOKEN`).
  - The first indexing runs in steps while Memory → Search is open (and after searches), within a daily budget of 9,000 updates (`KEBAB_VECTOR_DAILY_UPDATES`); the screen shows progress and the time left. Searches use what is already indexed. A provider failure never blocks a write or a search: the answer then comes from keywords only and says so.
- **When nothing matches well** (no note contains most words of the question, and no passage is close in meaning):
  - with search by meaning on, `vault_search` answers `"Nothing relevant found."` with at most 3 notes labelled as weak leads (`weakLeads`, each `weak: true`) instead of a list of results;
  - with keywords only, it still returns the results, flagged `confidence: "low"` (each `weak: true`) with a note: they may be unrelated, and a question in another language than the notes should be rephrased in that language.
- Each result has its best passage (`passage`, `heading`) and the engines that found it (`foundBy`: `keywords`, `meaning`). A profile's read folders apply to both engines.
- **Measure**: Memory → Search → _Measure on your own questions_ gives recall and wrong answers on questions you paste (numbers only). To compare providers locally: `npm run eval:bakeoff -- --questions <file> --vault <folder|github>` (see `tests/evals/recall/README.md`).

**Safe writes** (vault spec, lot A — same rules on every storage):

- Doggybrain remembers which version of each note each AI client read (`vault_read`, `vault_batch_read`, the `vault://` resources) or wrote itself. A client that rewrites (`vault_write`, `save_article`), deletes (`vault_delete`) or replaces with a move (`vault_move` with `overwrite: true`) a note it has **not read at its current version** is refused once: the answer (`error: "conflict"`, `reason: "unread"`) carries `current_sha`, who changed it last and when (when Doggybrain knows), and the note's current content (whole up to 20 KB, else an excerpt). That content counts as read: the same call made again goes through. With `sha`, a write is refused when the note changed since (`reason: "changed"`), with the current content too. `overwrite: true` on `vault_write` and `vault_delete` lets a write through anyway (recorded in the client's activity) and the answer says what it replaced (`overwrote`).
- `vault_append` needs no read: it retries by itself (three times, 200/400/800 ms plus jitter) when another client changed the note meanwhile; `create_if_missing: true` creates the note atomically when it does not exist yet (two clients creating today's note make one note with both blocks).
- **Memory → Storage → Writes**: _Protect unread notes_ (on by default; off, the write goes through and says what it overwrote) and, on GitHub, _Commit author_: **Each AI client** (default of every instance, existing ones included) — author `"<client> via Doggybrain" <client-<id>@users.noreply.doggybrain.invalid>`, committer unchanged (the token's owner), message `<client>: <tool> <path>` (or the client's own message) with the trailers `Doggybrain-Client: <id>` and `Doggybrain-Tool: <tool>` — or **The token owner** (as before). A public repository gets a warning on that screen and in Health. `vault_recent` names the client on KV and Drive too.
- A refusal never shows a note the client may not read (outside its read folders): no content, version nor last writer, and nothing counts as read — such a note can only be replaced with `overwrite: true`. `vault_move` needs read access to its source. A refused note that is external or written by an agent comes framed as untrusted content, like `vault_read` frames it.
- A replacing `vault_move` replaces exactly the version that was checked (each storage enforces it); a KV delete removes exactly the version checked, also across instances. **Google Drive** has no conditional write: a create-only write (`create_if_missing`) lists the folder again at once and 400 ms later, and keeps the oldest copy; two instances creating the same note closer together than Drive's listing lag can still leave two copies (both kept, nothing lost). Rewrites on Drive are serialised per instance; across instances there is a window of a few milliseconds between the version check and the upload.
- A version replaced or deleted without having been read can be recovered: GitHub's history, Drive's version history, or (Doggybrain storage) `vault_read` with `previous: true` — the last 3 such versions, each kept 7 days, written only once the write succeeded, and purged when the note is deleted.
- Commit names: a key the owner named appears under that name; a key without a name under the name its app declares, marked "(self-reported)". The `Doggybrain-Client` trailer and the noreply email carry the device id, or for a key without one a keyed hash of its id — never the token id.
- The server memory of reads is bounded by time: one key per note and per client app that read it, each expiring 7 days after its last write.

**Several notes at once** (vault spec, lot B — `vault_batch_write`):

- `ops`: 1 to 50 operations, in order — `{ op: "write", path, content, sha?, overwrite? }`, `{ op: "append", path, content, create_if_missing? }`, `{ op: "move", from, to, overwrite? }`, `{ op: "delete", path, sha?, overwrite? }` — plus an optional `message`. 2 MB of content in all; each storage keeps its own limit per note (KV: 256 KB); a path may appear only once (a move's source and destination included). A write or append without extension gets `.md`, like `vault_write`.
- **Every check before anything is written**: each operation goes through the rules of its single tool — paths, the reorganisation in progress, the memory folder and the profile note (rule 7, B-01), the write folders, read access to a move's source, and the safe-writes rules above (unread ⇒ refused with the content, counted as read; `sha`; `overwrite`). One refusal ⇒ nothing is written; the answer names the operation (`op_index`), or lists every refused note (`error: "conflict"`, `conflicts[]`, each a lot A refusal; at most 100 KB of their text in all, the others to read with `vault_read`). The same batch called again after merging goes through.
- **Per storage**: **GitHub** — one commit (Git Data API: one tree, one commit, a fast-forward of the branch, never forced); when the branch moved meanwhile on other notes the commit is rebuilt on it (3 attempts), when a note of the batch changed the batch is refused with its new content, and appends that lost such a race are applied again. **Doggybrain storage** — all or nothing at best: applied under the backend's lock, every version checked first, the notes already written put back at the first error, the index saved once. **Google Drive** — no multi-note transaction: the operations run in order and stop at the first error (`atomic: false`, `error: "partial"`, a `status` per operation: `applied`, `failed`, `not_attempted`); calling again with the same operations within the hour is safe — an operation this client already applied is recognised by its version and reported `already: true` (a delete of a note already gone counts as done); only that very batch is treated so, any other runs as new. On GitHub, a path that is a folder, lies under a note, or is a symbolic link is refused before anything is written (a file there would replace the whole folder, or retarget the link); the Doggybrain storage and Google Drive keep a note and a folder of the same name side by side.
- **Rules and approval**: the profile rule of `vault_batch_write` and those of the single tools it uses both apply — the strictest wins (`vault_delete` blocked or not allowed at the client's level ⇒ a batch that deletes is refused; a single tool under _Needs approval_ ⇒ the batch is, once). The owner approves ONE preview listing every operation (what, which note, size, first lines). Asks first: writes in its work folder only, never a delete, one `vaultWrites` per operation, refused whole when today's budget cannot cover it.
- **On GitHub**, the commit names the client like any write (`<client>: vault_batch_write <first path> +<n>`, trailers `Doggybrain-Client` / `Doggybrain-Tool: vault_batch_write`). The client's activity shows one entry per operation.
- **`vault_move` on GitHub is one commit** (no copy left behind if something fails midway, no more `partial_move` there; a repository too large to be listed in one request falls back to the copy-then-delete of before). The single tools keep one commit per call.

Notes carry a `provenance` in their frontmatter: `save_article` writes `provenance: external` (plus `source: <url>`), `vault_write` / `vault_append` add `provenance: assistant` when the note has none, and notes without the field count as `user`. An existing value is never overwritten. `vault_search` shows the provenance of each result; `vault_list` does not.

**Path rules from the conversation** (MCP first, lot M4): `vault_rules` shows the instance's path rules and the client's profile's, and tests a path ("can this client write here?"). `vault_rules_propose` changes one rule: adding a rule at the end, a `read-only` rule or a stricter mode is a restriction the owner may confirm in the conversation; removing or loosening a rule is confirmed in the browser only. A rule about a folder hidden from the client is never shown or changed from there.

## Facts (memory)

Required: nothing. A core connector, always loaded, even when the Memory Vault connector is disabled: it uses the same vault backend (KV or GitHub), always as the calling AI client sees it, so the folders of its profile apply.

Provides 3 tools:

- `memory_remember(subject, fact, category, source, tags?, replaces?)` adds one line to `Memory/<subject>.md` (`_brain/memory/<subject>.md` with the `_brain/` layout of Memory → Storage → Folders; the note is created when the subject is new), with its source and today's date: `- [preference] Prefers meetings in the morning #agenda (source: Telegram, 2026-11-29)`. An exact duplicate is not written. The answer lists up to 5 nearby facts on the subject; `replaces` substitutes one of them. Every write checks the version of the note it read. For a client on an Asks first profile it creates a `fact` proposal instead (Inbox; new facts without conflict can be accepted together).
- `memory_recall(query?, subject?, k?)` ranks the facts of the memory folder with the vault search ranking (accents and case ignored, stopwords dropped, the subject counting double), within the read folders of the client's profile. Each fact comes with its subject, category, source, date and id. Facts of a note written by an agent are framed as untrusted content.
- `memory_forget(id)` deletes the line of one fact; the note is kept. `open` effect: full access only.

A fact's id is the first 8 characters of the SHA-256 of its line, computed when read: a line edited by hand simply gets a new id. Lines the format does not recognise are kept as they are.

## Apify

Required: `APIFY_TOKEN`. Find it under [Apify Console → Account → Integrations](https://console.apify.com/account/integrations).

The Apify connector ships native wrappers for 6 LinkedIn actors (profile, company, posts, etc.) plus a generic actor runner protected by an allowlist. To allowlist additional actors, set `APIFY_ACTORS` to a comma-separated list of `username/actor-name` strings.

## Unipile (LinkedIn + WhatsApp)

Required: `UNIPILE_DSN` (e.g. `api41.unipile.com:17153`) and `UNIPILE_TOKEN`.

Sign up at [unipile.com](https://www.unipile.com), grab DSN + API token from **Settings → API**, then connect a LinkedIn account (Sales Navigator-tier recommended for higher daily quotas) and/or a WhatsApp account (scan the QR code from WhatsApp → Linked devices) via **Accounts → Add account**.

Provides 23 tools — LinkedIn prospection, messaging, networking and content, plus personal WhatsApp:

- `linkedin_send_connection` — send a connection request and verify it actually went through (3-poll verify-after-write at 2s/5s/10s). Returns `verified: true|false` — never silent ambiguity. Same `(profile_url, note)` combination is deduped for 90 days; change the note to retry. Per-account daily/weekly caps enforced (25/day, 100/week by default).
- `linkedin_get_relationship_status` — read the network distance (1/2/3/null) of a profile relative to your connected account.
- `linkedin_send_message` — send a LinkedIn DM to a 1st-degree connection. Attachments supported (PDF / PNG / JPEG / GIF, ≤15MB per file, ≤5 files). Verified-after-write (polls at 5s + 10s).
- `linkedin_send_inmail` — send a paid LinkedIn InMail. REQUIRES `allow_inmail: true` to confirm credit usage. Tracks `credits_used` / `credits_remaining` via inmail_balance bracketing. Requires Premium / Sales Navigator / Recruiter.
- `linkedin_engage` — super-tool: routes to `send_message` (1st-degree), `send_connection` (2nd/3rd), `send_inmail` (out-of-network with `allow_inmail: true` + `inmail_subject`), or skip. Supports `dry_run: true` to preview the action without executing.
- `linkedin_list_pending` — list pending LinkedIn invitations sent from the account, with `age_days` and `has_note`. Optional `older_than_days` filter for cleanup loops ("withdraw invitations sent >30 days ago without a note").
- `linkedin_list_inbox` — list LinkedIn conversations (read-only). Filter by `unread_only` and `since_days`. Returns chat_id, attendee, unread state, and last-message timestamp.
- `linkedin_read_messages` — read one LinkedIn conversation by `chat_id` or `profile_url`. Returns inbound + outbound messages, sorted oldest-first.
- `whatsapp_list_inbox` — list WhatsApp conversations (read-only). Filter by `unread_only` and `since_days`. Returns chat_id, name, `conversation_type` (single/group/channel), and unread state.
- `whatsapp_read_messages` — read one WhatsApp conversation by `chat_id`. Returns inbound + outbound messages, sorted oldest-first.
- `whatsapp_find_chat` — find a WhatsApp group or 1:1 chat (and contacts) by name fragment or phone number to get its `chat_id`.
- `whatsapp_search_messages` / `linkedin_search_messages` — keyword search over recent messages (one chat or the whole inbox, last 30 days by default).
- `whatsapp_send_message` — send to a chat (person or group) or to a phone number. Preview first; sends only once you approve it (see below).
- `linkedin_reply` — reply in any existing LinkedIn conversation by `chat_id`. Preview first; sends once approved.
- `linkedin_get_profile` — person or company profile from a URL.
- `linkedin_list_connections` — your 1st-degree connections, optionally filtered by name/headline words.
- `linkedin_search` — search people / companies by keywords or replay a LinkedIn / Sales Navigator search URL.
- `linkedin_list_posts` — recent posts of a person or company.
- `linkedin_react_post`, `linkedin_comment_post`, `linkedin_create_post` — engage and publish (preview first; acts once approved).
- `linkedin_cancel_invitation` — withdraw a stale pending invitation.

Every outgoing action (the spec-v2 tools above and `linkedin_send_connection`, `linkedin_send_message`, `linkedin_send_inmail`, `linkedin_engage`) first returns exactly what it would do and sends nothing. Daily caps, a 10-minute duplicate guard, and the kill switches `KEBAB_UNIPILE_WRITES_DISABLED` / `KEBAB_UNIPILE_WHATSAPP_WRITES_DISABLED` / `KEBAB_UNIPILE_LINKEDIN_WRITES_DISABLED` apply when it runs.

**Approving sends — `KEBAB_APPROVAL_MODE`.**

- `link` (default): the preview comes with an approval link. Open it (you sign in like on `/config`), check the account, recipient and exact text, then click **Approve** or **Reject**. Tell the assistant it is approved: it calls the tool again with the `preview_id` and Doggybrain sends the approved payload, once — whatever the assistant passes on that call. Links expire after 15 minutes. `confirm: true` on its own is refused. Attachments must be resent identical (they are checked by hash, not stored). When your AI client can ask you itself (MCP elicitation) and the profile approves "In the AI client" (the default, except _Asks first_), the same preview is shown in the conversation instead: approve it there and it is sent at once, once. On Docker / self-hosted instances set `KEBAB_PUBLIC_URL` (e.g. `https://mcp.example.com`) so the link points to your host; on Vercel it is derived automatically.
- `confirm`: the previous behaviour — the assistant sends after `confirm: true` (spec-v2 tools) or directly (historical LinkedIn tools). The assistant can then approve on its own; use it only if you accept that.

See `docs/SECURITY.md` → _Trust model_ for what is and is not protected.

All read tools are strictly read-only — no audit log, no rate-limit, no message sending.

## Browser automation

Required: `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`, `OPENROUTER_API_KEY` (for Stagehand's LLM-driven actions).

Sign up at [browserbase.com](https://www.browserbase.com), create a project, and grab the keys.

## Linear

Required: `LINEAR_API_KEY`. Generate a Personal API Key from Linear → Settings → API → Personal API keys.

Provides 6 tools: list issues, get issue, search issues, list projects, create issue, update issue. All tools support name resolution (team names, state names, etc.).

## Airtable

Required: `AIRTABLE_API_KEY`. Create a Personal Access Token at [airtable.com/create/tokens](https://airtable.com/create/tokens) with read/write scopes for the bases you want to expose.

Provides 7 tools: list bases, list tables, list records, get record, create record, update record, search records.

## Webhook Receiver

Set `KEBAB_WEBHOOKS` to a comma-separated list of webhook names (e.g. `stripe,github`). Inbound payloads are POSTed to `/api/webhook/<name>`.

Optional HMAC-SHA256 validation: set `KEBAB_WEBHOOK_SECRET_<NAME>` per webhook (e.g. `KEBAB_WEBHOOK_SECRET_STRIPE=whsec_...`). The receiver validates the `x-webhook-signature` header against the payload.

Three MCP tools: `webhook_last` retrieves the most recent payload, `webhook_list` shows all active webhooks, and `webhook_history` returns the recent payload history for a named webhook.

## Composio

Required: `COMPOSIO_API_KEY`. Get it from [composio.dev](https://composio.dev) → Settings.

Provides 2 meta-tools (`composio_action`, `composio_list`) that bridge to 1000+ app integrations. Connect your apps in the Composio dashboard first.
