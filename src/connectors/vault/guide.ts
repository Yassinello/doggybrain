/**
 * Credential / setup guide for the vault connector (markdown, shown in
 * /config → Connectors). Vault spec FIX-04: the storage is chosen in
 * Memory → Storage (memory spec v2, MST-01/02); environment variables still
 * win when they are set.
 */
export const VAULT_GUIDE = `Read, write, search, and link Markdown notes — your long-term memory, shared by every client.

### Where the notes live
Choose it in **Memory → Storage**:
- **Doggybrain storage** — the notes are kept in this instance's own store (Upstash, or the local file in Docker / dev). Nothing to set up. Limits: 256 KB per note, 5,000 notes; a warning appears above 50 MB in total.
- **GitHub repository** — paste a fine-grained token, pick the repository (and a folder, if you like) and click **Test access**. You can also open the notes in Obsidian; every write becomes a git commit, so you get full history for free.
- **Google Drive** — pick an account connected in the Google connector and a folder.

Moving the notes from one storage to another is a copy started from the same screen. Environment variables win over the screen, which says so: \`KEBAB_VAULT_BACKEND\` (\`kv\`, \`github\` or \`drive\`), or \`GITHUB_PAT\` with \`GITHUB_REPO\` (and \`GITHUB_BRANCH\`, default \`main\`).

### GitHub token
1. Go to [github.com/settings/personal-access-tokens](https://github.com/settings/personal-access-tokens/new) and create a **fine-grained** personal access token
2. Under **Repository access**, pick _Only select repositories_ and choose your vault repo (a **private** repo is recommended; it can start empty)
3. Grant **Contents: Read and write** and **Metadata: Read-only**
4. Paste it in **Memory → Storage** (it is kept with your other credentials, never shown again)

### Safe writes (every storage)
- **Protect unread notes** (Memory → Storage → Writes, on by default): an AI client that rewrites, deletes or replaces a note it has not read at its current version is refused, and the answer gives it the note's current content — which then counts as read, so the same call made again goes through. \`vault_append\` never needs a read: it retries by itself when another client changed the note. \`overwrite: true\` replaces a note anyway (recorded in the client's activity).
- **Several notes at once** (\`vault_batch_write\`): up to 50 writes, appends, moves and deletes in one call — **one commit** on GitHub, all or nothing on the Doggybrain storage; on Google Drive they run in order and stop at the first error (each operation says whether it was applied). Each operation follows the rules of its own tool, and a client whose profile needs your approval for one of them asks it once for the whole batch. \`vault_move\` is one commit on GitHub too.
- **Commit author** (GitHub): each commit names the AI client that wrote it — author "_Claude_ via Doggybrain", message "_Claude_: vault_write Projects/plan.md", trailers \`Doggybrain-Client\` and \`Doggybrain-Tool\`; the committer stays the token's owner. Switch to **The token owner** to keep client names out of the history (recommended for a **public** repository: the screen warns about it).

### Move a GitHub vault into Doggybrain storage
On this card, **Import GitHub vault into KV** copies the repository's Markdown files (other files are skipped, notes over 256 KB are reported as too large). A note that exists in both with different content is kept as it is here, unless you tick **Overwrite notes that exist in both**. The import never switches storage by itself: choose it in Memory → Storage when you are ready.

### Troubleshooting
- _404 on the repo_: the token wasn't granted access to that specific repo — edit it and add it.
- _"Note changed since it was read"_ (or _"you have not read this note at its current version"_): someone (another AI client, Obsidian, you on GitHub) changed the note since this client read it, or this client never read it. The answer carries the current content: merge your change into it and write again (with the new \`sha\`, or without: the content returned counts as read). Nothing was overwritten.
- _"Not a text note"_ or _"Too large to read as a note"_: the file is a PDF, an image or another binary file, or bigger than 10 MB. Open it in GitHub, Google Drive or Obsidian.
- _Search returns nothing fresh (GitHub)_: GitHub's search index lags by 1–2 minutes after a commit; that's normal.
- _A note is missing from listings (Doggybrain storage)_: it comes back on its own within a few minutes; to fix it now, click **Rebuild index** on this card. Notes themselves are never lost.`;
