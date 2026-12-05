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

### Move a GitHub vault into Doggybrain storage
On this card, **Import GitHub vault into KV** copies the repository's Markdown files (other files are skipped, notes over 256 KB are reported as too large). A note that exists in both with different content is kept as it is here, unless you tick **Overwrite notes that exist in both**. The import never switches storage by itself: choose it in Memory → Storage when you are ready.

### Troubleshooting
- _404 on the repo_: the token wasn't granted access to that specific repo — edit it and add it.
- _"Note changed since it was read"_: someone (another AI client, Obsidian, you on GitHub) changed the note between your read and your write. Read it again with \`vault_read\`, then write again with the new \`sha\`. Nothing was overwritten.
- _"Not a text note"_ or _"Too large to read as a note"_: the file is a PDF, an image or another binary file, or bigger than 10 MB. Open it in GitHub, Google Drive or Obsidian.
- _Search returns nothing fresh (GitHub)_: GitHub's search index lags by 1–2 minutes after a commit; that's normal.
- _A note is missing from listings (Doggybrain storage)_: it comes back on its own within a few minutes; to fix it now, click **Rebuild index** on this card. Notes themselves are never lost.`;
