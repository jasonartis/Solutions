# Handoff 2026-12-04 — resilience rank 2: nightly copy of uploaded files to B2 (fresh chat, **Opus**)

Why Opus: touches prod data, backup crypto and a CI workflow (docs/28 B.4b rank 2). Why now: uploaded files have NO
backup today (docs/28 F1; the dump holds `storage.objects` rows, not the files). The authoritative brief is
[docs/28 B.4b "Rank 2"](../28-vendor-accounts-and-evacuation-plans.md); this file is the paste-ready wrapper.
Run it AFTER (or independently of) the Fable-MEDIUMs chat ([handoff-2026-12-04-fable-mediums.md](handoff-2026-12-04-fable-mediums.md));
it has no migration, so it does not collide with that chat's version numbers.

## Paste-ready prompt

You are Opus. Task: docs/28 B.4a rank 2 — a nightly encrypted copy of prod's uploaded files (Supabase Storage) to the
private B2 bucket. Read first: CLAUDE.md, docs/28 F1 + B.4b "Rank 2" + B.6 "Storage restore", docs/12 "Backups",
`.github/workflows/backup-b2.yml`, `scripts/backup-to-b2.mts`, `scripts/b2.mts`, `scripts/backup-restore-from-b2.mts`,
`scripts/b2-create-backup-key.mts`. The founder initiated this rank (2026-12-04).

Build (all per the brief, nothing speculative):
1. MEASURE FIRST and record it: list every prod Storage bucket and object, total object count and bytes. The size
   decides full-copy-each-night vs changed-files-only (the brief: full copy unless the size says otherwise).
2. Decide by measuring how to read the files: a prod service key as a NEW GitHub secret (founder pastes it; give him
   exact clicks and say WHERE to type it and "never paste it in chat"), or the DB connection + Storage API with what is
   already a secret (`PROD_SUPABASE_DB_PASSWORD`/`_PROJECT_REF`). Prefer no new secret if it works without weakening
   anything; say which you chose and why.
3. A step (same workflow or a sibling) that downloads each file, tars, encrypts with `age` to
   `scripts/backup-recipient.txt`, uploads under its own prefix (e.g. `storage/`) with the same 30-day lock. The
   existing write key (`github-backup-writer-exact`) is bucket-only, so it can already write a new prefix; its nightly
   checks (no read/list/delete) must stay green unchanged. Same rules as the DB backup: no artifact, NOTHING about file
   contents or names in the public log, fail loudly.
4. Restore half: extend `backup-restore-from-b2.mts` so a drill decrypts the files into a scratch folder and checks
   every `storage.objects` row has its file and 3 random checksums match. The private key is the file on the
   founder's PC (docs/12 path), read by path, never pasted in chat; he must be in the chat for that run.
5. Do not touch the DB backup's behaviour. Run `pnpm backup:prod` is NOT needed (no migration).

Done = one workflow run green on prod data AND a restore of it passes the checks; before/after recorded in docs/12
"Backups" with the new prefix; docs/28 B.4a rank 2 struck through + dated; journal entry; CLAUDE.md "Live warnings"
backup bullet updated (one line: files now backed up, size, prefix); vendor page note if the Storage row text changes.
Commit only your files (`git commit -- <paths>`, never -A). `git push` needs the founder's explicit go in that turn
(CI deploys master; a workflow change is pushed code). Founder-gated: the secret paste (if any), the push, and the
restore run needing his private key file.
Cautions from CLAUDE.md that apply: Git Bash path rewriting (`MSYS_NO_PATHCONV=1`), scripts needing tsx must live in
the repo, never `-i` with `-F` in grep, check `git log origin/master..HEAD` for other sessions' commits before any push.
