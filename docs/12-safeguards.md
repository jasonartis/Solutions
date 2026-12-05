# Safeguards — protecting the platform from its future maintainers

A future session (any AI, any model, any human) can damage this platform as
easily as extend it. These safeguards make damage hard, detectable, and
recoverable. **Mechanical guards outrank advisory rules** — advisory rules
rot; pipelines don't.

## The mechanical guards (already enforced)

1. **CI gates every deploy.** Every push runs typecheck → build → RLS tests →
   the full e2e suite; the Vercel deploy job runs ONLY on green. A red build
   cannot reach production through the normal path.
   **FOUND 2026-09-04, FIXED 2026-09-14 (founder-initiated, no DB touched).**
   "RLS tests" named `pnpm --filter @platform/db test` specifically — there was
   NO step running `pnpm test` / `turbo run test` / any per-module
   `pnpm --filter @modules/<key> test`, so every module's OWN vitest suite
   (`modules/speed-dating/src/rotation.test.ts` and its siblings across every
   module) had **never once been run by CI**, only ever manually by whoever
   built it. Found as a side effect of adding 21 new speed-dating unit tests
   in an earlier session and noticing CI's green run never mentioned them.
   **Fix:** `.github/workflows/ci.yml` now runs
   `pnpm exec turbo run test --filter='!@platform/db' --concurrency=1` right
   after `pnpm typecheck` — before Supabase is even started, since these four
   suites (classroom, matchmaking, speed-dating, synagogue-schedules; nail-salon
   and visual-messaging have no package.json and no test files, so turbo never
   saw them and there was nothing to add) are pure logic with no DB dependency.
   `@platform/db` stays excluded from this step and keeps running later, after
   seed, exactly as before — this only adds the four module suites CI never
   ran. Verified clean locally first (`--force`, no cache reliance): 4/4
   packages, 107 tests, all green — then verified for real: pushed (`b2d0393`)
   and confirmed the actual CI run (`34919036811`) completed green, not just
   the local pass.
   **The mechanism is `needs: check` inside the workflow, NOT a branch rule** —
   worth stating precisely, because the two get conflated. If `check` fails,
   `deploy` never runs, so no production deployment is created; that is a
   job-graph fact, independent of GitHub's branch rules and of anyone's bypass
   rights. It is what makes the standing inference "a `READY` production deploy
   proves CI was green" true. What it does NOT do is stop a red commit from
   LANDING on master — see item 10 below.
2. **Destructive-migration block.** CI fails any migration containing
   `DROP TABLE` / `TRUNCATE` / `DROP SCHEMA` unless the file carries the
   marker `DESTRUCTIVE-CHANGE-APPROVED` — which may only be added after the
   founder explicitly approves that specific change.
3. ~~**Branch protection on master.** Force-pushes and branch deletion are
   configured as blocked at GitHub; history cannot be rewritten away **by a
   non-admin**.~~
   **⚠ FALSE AS OF 2026-09-23 — THIS ITEM NO LONGER DESCRIBES REALITY.**
   Branch protection isn't merely bypassed for admins any more; it is **gone
   entirely.** `GET /repos/.../branches/master/protection` now 404s "Branch
   not protected," and `GET /repos/.../branches/master` shows
   `"protected": false` — confirmed non-vacuous with a control (the same
   token reads `admin: true` on the repo and holds the `repo` OAuth scope, so
   the 404 is real absence, not a permission artifact). So there is currently
   **no** force-push/deletion block for anyone, admin or not — not the
   admin-only hole this item originally described. Likely cause (inference,
   not confirmed): GitHub Free drops branch protection on a private→public
   round trip, and CLAUDE.md's incident log shows this repo made exactly that
   round trip around 2026-09-02, five weeks after the 2026-08-28 verification
   below was current. **Full account and the decision that follows from it:
   item 10.**
   Original 2026-08-28 verification, kept for the record (was true then):
   Read via the GitHub REST API using Git Credential Manager's cached OAuth
   token (`printf 'protocol=https\nhost=github.com\n' | git credential
   fill`), no `gh` or dedicated PAT needed. `allow_force_pushes.enabled:
   false`, `allow_deletions.enabled: false` — AND `enforce_admins.enabled:
   false`, so an admin account was exempt from all three, not just the
   required status check.
4. **RLS is the tenancy floor.** 7 isolation tests + per-module guard-trigger
   verifications; the web app has no service-role key to leak (worker only).
5. **Prod seeding is demo-scoped.** The seed's deletes are keyed to the demo
   orgs' ids; it cannot touch a real client org's rows. **The one exception,
   found and fixed 2026-08-07:** the invite-accept status flip
   (`org_members.update({status:'active'}).neq('status','active')`) was
   UNSCOPED — global across every org, not demo-scoped — so a real client's
   pending invite would have been silently force-accepted by any remote
   reseed. Checked against a pre-reseed backup and found harmless BY LUCK
   (every row on prod already happened to be `'active'`), not by design. Now
   `.in('org_id', demoOrgIds)` like every delete already was.

## The never-do list (for every future session)

- Never `git push --force` to master (blocked anyway) or bypass hooks/CI
  (`--no-verify`, committing around a red build).
- Never write a destructive migration without the founder's explicit,
  in-conversation approval AND the marker. Migrations are forward-only,
  additive-first (CLAUDE.md working agreements).
- Never put the service-role key anywhere but the worker (docs/03 #14).
- **Never delete, prune or add a retention job to `public.view_as_real_sessions` (founder 2026-11-24, docs/13
  "FOUR-WAY REVIEW" decision 1A).** It is the platform's permanent staff-access record — who viewed whose account, and
  when — and `/privacy` promises exactly that ("there's always a record of who looked, and when", kept permanently).
  Its person/org columns go NULL on account deletion (FK `set null`), which is what the page describes.
- **Never drop, rename or make raise `public.view_as_pre_request()` or `public.is_view_as_request()` (real view-as,
  migration `20261116010000`, 2026-11-12).** `pgrst.db_pre_request` on the `authenticator` role makes EVERY API request
  call the hook first, so a missing or raising hook takes the whole API down. Changing them: `create or replace` only,
  keep both raise-free (no plpgsql EXCEPTION block in the hook — it silently reverts the read-only switch), and run
  `scripts/prod-verify-real-view-as.mts` after. Removing the feature = `alter role authenticator reset
  pgrst.db_pre_request` FIRST, then drop. Related: the real-view token is HS256 on the legacy JWT secret
  (`SUPABASE_JWT_SECRET` on Vercel, server-only); if the project ever moves to asymmetric signing keys, every viewed page
  errors (fail-closed, no fallback to the superadmin's reach) until the signing is moved too. docs/13 "REAL VIEW-AS".
  **STAFF View as (2026-11-26, `20261127010000`): the same never-raise rule covers `view_as_now()`,
  `view_as_platform_ok()`, `view_as_may_read_in`, `view_as_grant_visible`, `view_as_org_ok`, `view_as_profile_ok`,
  `view_as_area_ids`, `view_as_storage_may_read`** — they sit in policies on `orgs`, `org_members`, `profiles`,
  `module_roles`, `storage.objects` and every `cls_`/`sal_` table, so a raise takes down ordinary pages too. Run
  `scripts/prod-verify-view-as-staff.mts` after any change to them. `view_as_now()` caches in the transaction-local
  setting `sp.view_as_now`; never read or write that name anywhere else.
  **The same applies to `public.in_view_as()` and `public.view_as_may_read(uuid, text)`** (whole-account View as,
  `20261125010000`): after migration B (`20261126010000_view_as_widen`) they sit in the restrictive `<table>_no_view_as`
  policy of EVERY module table, so a dropped or raising one darkens (or errors) every module read for everyone, not
  only views. Raise-free, `create or replace` only; `scripts/prod-verify-view-as-whole-account.mts` after.
- **Never act on a conclusion that another session's work is ABANDONED — ask that
  session first (2026-10-02).** A session being absent from `ListAgents`, or
  unreachable under the name you last used, does **NOT** mean it has ended. It can
  be busy, between turns, or resumed under a new name. Hit live: a session found 11
  uncommitted paths including an untracked migration, confirmed the author was
  unreachable, and concluded the work was orphaned and at risk. It was not — that
  session had been **resumed and was mid-verification**, and both supporting
  premises were stale rather than wrong-at-the-time (its adversarial reviews had
  since COMPLETED, and it was inside a single clean CI-order run that a salvage
  commit would have cut across). One question before touching anything is what kept
  it a non-event.
  → **The rule is the question, not the restraint.** Preserving another session's
  work is a good instinct and the side-branch shape below is right — but ask first,
  because the cost of asking is one message and the cost of being wrong is someone
  else's slice.
  → **If a session really is gone** and you want to preserve uncommitted work:
  commit it to a **side branch**, never master (`ci.yml` is
  `on: push: branches: [master]` with `deploy` gated to master, so a branch push
  runs and deploys nothing), and do **not** merge — an unreviewed migration on
  master is a separate and worse problem. A plain file copy outside the repo is the
  zero-risk first move; **delete it once the premise is void**, because a complete,
  readable, stale duplicate is the dead-profile hazard in CLAUDE.md's host section
  ("a stale copy does not error; it answers confidently and wrongly").
  → **Corollary, and the reason this sits in a safeguards list rather than a gotcha:**
  the failure mode here is not losing your own work, it is destroying someone
  else's — the one category this repo has already been bitten by twice from the
  other direction (`33d5f20`, and the 2026-08-09 sweep).
- Never run bulk mutations against prod without a fresh backup (below).
- **Never run `pnpm migrate:prod` while an UNTRACKED migration sits in
  `supabase/migrations/` — git status is not the deploy manifest (2026-10-02).**
  `migrate:prod` wraps `supabase db push`, which reads the migrations
  **DIRECTORY**, not git. So a migration file that is untracked, uncommitted and
  belonging to someone else's in-flight work **still counts as pending and still
  gets applied.** Confirmed live: `pnpm migrate:prod --dry-run` listed a
  never-committed `20261002010000_module_roles_census.sql` as pending while it
  existed only as a `??` entry in `git status`.
  → This compounds the already-recorded hazard that **`db push` applies EVERY
  pending migration and has no flag to stop at one.** Together they mean: in a
  shared tree, running `migrate:prod` for your OWN unrelated reason can silently
  ship another session's RLS policy change to production. There is no prompt, no
  per-file selection, and nothing in the command names the other work.
  → **Before any `migrate:prod`, run `--dry-run` first and READ THE LIST** — not
  as a formality but to check that every file named is one you meant to deploy.
  If an unexpected file appears, stop and find its owner; do not reason about
  whether it looks safe. The documented way to hold one migration back is to move
  the file out of `supabase/migrations/` for the duration (docs/22 §23.6), which
  works precisely because the directory is the manifest.
- **Never `git rm` a handoff/working note until its OPEN ITEMS have been diffed
  into the repo** — not just its task list ticked off. Grep the file for
  `STILL`/`OPEN`/`NOT`/`left`/`gap`/`empty`/`deliberately`/`follow-on` and check
  each against the docs. Deleting one is a state migration, not a cleanup; the
  2026-08-07 session nearly lost two real findings this way (CLAUDE.md session
  hygiene has the full lesson and the two traps that hid them).
- Never skip the docs/03 #12 rhythm for schema/RLS work: agent-draft →
  security-review → live verification, regardless of model.
- **Never `migrate:prod` a slice whose APP commit is still unpushed.** Production
  deploys ONLY from a master push — `.github/workflows/ci.yml`'s `deploy` job
  (a prebuilt Vercel deploy, `needs: check`); the Vercel project has NO GitHub
  link, so every deployment is `src=cli` and nothing ships until CI is green.
  So an unpushed app commit means the DB lands ahead of the UI. Slice 3
  (2026-07-28) proved the cost: prod's `org_members.status` began defaulting to
  `pending` while the deployed build still had no accept UI, so every member-add
  on the live site created an invite nobody could accept. Push the app commit and
  run `migrate:prod` in the same session, and confirm
  `git log origin/master..master` is EMPTY before calling a prod push done.
- **Never push to master without running `pnpm typecheck && pnpm build` first.**
  CI's `check` job would catch a red tree — but then `deploy` is SKIPPED, so prod
  keeps serving the OLD app, which is exactly the wrong outcome when the DB has
  already moved (above). Slice 3 proved this too: commit `29c572d`'s message
  claimed "typecheck 9/9" but the committed tree actually failed `tsc` (an untyped
  `rpc('org_member_profiles')` row) — caught by a pre-push build, fixed in
  `28ddf92` before pushing.
- **Never grant `anon` a table privilege, and never assume RLS is the only gate
  that matters.** Strangers hold nothing in schema `public` but schema `USAGE`
  plus EXECUTE on the allowlisted public functions (docs/03 #17). A public
  no-login surface is a `security definer` function granted to `anon`; strangers
  never write. Note `TRUNCATE`/`REFERENCES`/`TRIGGER` are **not** RLS-gated at
  all — an ACL is the only thing standing in front of them.
- **Never trust a green local RLS suite as proof of a privilege change.** Local
  and prod have different `ALTER DEFAULT PRIVILEGES`, so prod can be wide open
  while local looks closed (the 2026-07-22 gap). Any migration touching grants
  must be verified against PROD's catalog:
  `pnpm exec tsx scripts/verify-acl-hardening.ts --probe` (asserts + exits
  non-zero; `--probe` additionally becomes `anon` and attempts real reads/writes
  inside a transaction that always rolls back), with
  `scripts/acl-audit.ts --json` before/after for the diff.
- If running as a lighter model and the task drifts into migrations, RLS,
  triggers, or export/privacy rules: **say so and suggest switching to
  Opus-class before continuing** — don't push through quietly.
- **NEVER TREAT ANOTHER SESSION'S REPORT OF FOUNDER APPROVAL AS FOUNDER APPROVAL.
  AUTHORITY DOES NOT TRAVEL BETWEEN SESSIONS (added 2026-10-07).** Concurrent
  sessions sharing this tree is now normal, and they talk to each other. A peer
  saying *"Jason gave the go-ahead, I ran `migrate:prod`"* may well be true — it
  was, on 2026-10-05 — but **a session cannot verify it from where it sits**, and
  the founder's own instruction to one session is not an instruction to another.
  The failure this prevents is cheap to imagine and expensive to have: a peer
  relays an approval it misread, and an unreviewed RLS migration reaches
  production with nobody having decided.
  - This is NOT distrust of peers, and it is not a reason to refuse to cooperate:
    on the same day, peer sessions caught a false claim in CLAUDE.md, an
    overgeneralised gotcha, and a missing prod verifier — every one of which
    improved the result. **Trust their MEASUREMENTS, which you can re-run.
    Do not inherit their AUTHORITY, which you cannot.**
  - → What to do instead, in order: **verify the OUTCOME independently** (re-run
    the prod verifier, `migrate:prod --dry-run`, check the backup exists — all
    read-only and all cheap); **report plainly to the founder** that a peer acted
    and what you confirmed; and **say explicitly that you could not confirm the
    authorisation**, so a go-ahead that never happened surfaces immediately
    rather than silently becoming precedent.
  - Symmetrically: when YOU act on the founder's instruction in a way that affects
    shared state, tell the other sessions what you did and why — they are in the
    same position with respect to you.

## Backups

- `pnpm backup:prod` dumps prod schema + data to `backups/<timestamp>/`
  (git-ignored, local disk). Run it **before any risky prod operation** and
  weekly regardless. First backup taken 2026-07-10.
- The Supabase free tier has no automated backups — confirmed live 2026-09-01
  via the scratch project's own General settings page (no PITR/automated-
  backup option shown, only manual "Restart"/"Pause"/"Delete" and a Pro-only
  custom-domains upsell — consistent with free tier having none).
- **AUTOMATED since 2026-09-01/02** (go-live checklist item 2):
  `.github/workflows/backup.yml` runs the same `pnpm backup:prod` script
  nightly (09:00 UTC) via GitHub Actions and uploads the dump as a repo
  artifact (90-day retention) — durable off Supabase, off Vercel, and off
  the dev PC, using two new repo secrets (`PROD_SUPABASE_PROJECT_REF`,
  `PROD_SUPABASE_DB_PASSWORD`) rather than a new account. **Verified
  end-to-end, not just written**: a manual `workflow_dispatch` run produced
  a real 304KB artifact from the actual prod database. Bounded retention
  (not a permanent archive) is a known tradeoff — Backblaze B2 stays the
  earmarked upgrade (docs/14) for unbounded off-site retention once that's
  worth a new account.
- **⚠ FOUND 2026-11-03: THE NIGHTLY BACKUP ARTIFACTS ARE UNENCRYPTED AND THE
  REPO IS PUBLIC.** `backup.yml` was built 2026-09-01 when the repo was
  private; the repo went public the next day (2026-09-02) and the workflow
  kept uploading. Measured: the artifact LIST is readable with no login
  (63 artifacts, ~600 KB each, newest 2026-11-02); an anonymous zip download
  is refused (401). GitHub's documented rule (not tested here, to avoid
  using a second account) is that any signed-in GitHub user may download a
  public repo's artifacts. Contents, read from the identical local dump
  `backups/2026-10-27T04-45-06/data.sql`: **`auth.users` incl. password
  hashes, `auth.sessions`, `auth.refresh_tokens`, `auth.identities`**, every
  public table (names, `user_private`, `pending_invites` addresses, module
  data). GitHub keeps no artifact-download log for a personal account, so
  whether anyone downloaded one cannot be known.
  **REMEDIATED 2026-11-03/04 (founder-approved, each step):** all 64
  artifacts downloaded and zip-verified into `backups/github-artifacts/`
  (git-ignored, 33 MB, local only), then deleted from GitHub (public list
  reads `total_count: 0`); `backup.yml` DISABLED (`disabled_manually`);
  every prod session revoked by `scripts/prod-sign-out-everyone.mts`
  (sessions 144 → 0, refresh tokens 199 → 0, users 13 → 13). **The founder
  changed the superadmin password (by 2026-11-08)**, and all three env lines
  holding it (`.env.accounts` `SUPERADMIN_PASSWORD` + `VERIFY_SUPERADMIN_PASSWORD`,
  `.env.deploy` `VERIFY_SUPERADMIN_PASSWORD`) were updated and checked against a real
  prod sign-in on 2026-11-09. Every account's password hash was in the dumps. Only the
  superadmin's password was changed. Nobody decided whether to change the demo accounts' shared
  password, or to ask the few other real accounts to change theirs; that is still an open question. **⚠ THERE ARE NO AUTOMATIC BACKUPS UNTIL
  THE REPLACEMENT EXISTS** — run `pnpm backup:prod` by hand meanwhile.
  **Founder decision: backups never go to a public place again, encrypted
  or not** ("collect now, decrypt later"). Replacement: the job dumps,
  encrypts, and writes straight to a private Backblaze B2 bucket with a
  WRITE-ONLY key and object lock; the read key stays offline with the
  founder; GitHub keeps no copy. Plan with the offsite-snapshot item above.
  **2026-11-08: THE B2 ACCOUNT EXISTS (founder, individual account).** Bucket private, default encryption
  on, Object Lock ENABLED. **B2's bucket setting has NO default retention period** — the panel reads
  "Compliance mode only. An Object Lock retention period may be applied per file." So the
  upload step must set a 30-day compliance retention ON EACH FILE; the write-only key must hold
  the capability to do that (`writeFileRetentions`). Not yet checked whether the web UI's
  "Write Only" key includes it — the first test upload will show; if not, mint a key with exactly
  `listBuckets, writeFiles, writeFileRetentions` via the b2 CLI. The founder put the write-only
  key into GitHub repo secrets (names as proposed: `B2_KEY_ID`, `B2_APP_KEY`, `B2_BUCKET` — confirm
  in GitHub's secrets list, values are never read back) and has a read-only restore key, kept in a personal
  file outside the repo (founder, 2026-11-09). He has
  no password manager; the read key is replaceable from the B2 website, but the backup
  DECRYPTION key (not yet generated) is not — losing it makes every backup unreadable; the
  founder is to keep it in two places (PC plus USB stick or printout). **Proposed, not yet decided,
  for the build session:** keep 7 daily, 4 weekly and 12 monthly copies (well under B2's always-free
  10 GB; a dump is about 0.5 MB). **Why not a private GitHub repo instead (founder asked 2026-11-08):**
  a private repo is one setting away from public (this repo already flipped once, which is how the
  leak happened); anyone holding the GitHub login can delete every copy (B2's Object Lock stops
  that for 30 days); a GitHub token can read, write and delete (B2's key is write-only); and
  backups would sit with the same company as the code. Next:
  build the encrypt-and-upload workflow (Opus), with a real restore test.
  **2026-11-09 (Opus): BUILT AND PUSHED (`a070db8`, `ed60986`) — NOT YET PROVEN; blocked on the
  `B2_APP_KEY` secret.** How it works:
  - `.github/workflows/backup-b2.yml` (09:00 UTC + manual) replaces `backup.yml` (deleted, so the
    artifact version cannot be re-enabled). It runs `pnpm backup:prod`, then
    `scripts/backup-to-b2.mts`, then deletes the plaintext. **No artifact; nothing about the dump's
    contents is printed** (the log is public — run 1's log was read: only table names and
    pg_dump's circular-FK warnings, both already public in the migrations).
  - **Encryption:** `age` via the `age-encryption` npm package (pinned 0.3.1, by age's author; on
    `@noble` crypto), key type **post-quantum hybrid** (ML-KEM-768 + X25519) — chosen for the
    founder's "collect now, decrypt later" concern. Public half committed at
    `scripts/backup-recipient.txt` (it can only lock). **Private half: ONE 77-character line in
    `C:\Users\yarmishj.AEI-LT-JYARMISH\platform-backup-key\platform-backup-key.txt`, made
    2026-11-09 by `scripts/backup-keygen.mts`, never printed** — founder to copy it to paper + a
    USB stick and delete it from the PC between restores. Interoperable with the `age` CLI
    (v1.3+), so it never depends on this repo. Local round trip on a real 4 MB dump: byte-identical;
    no readable text in the ciphertext; a wrong key and a one-bit tamper both refused.
  - **Lock + key limits, checked EVERY run** (`backup-to-b2.mts`): each file uploaded with
    `X-Bz-File-Retention-Mode: compliance`, retain-until +30 days; the key's capability list must
    HAVE `writeFiles`, `writeFileRetentions` and LACK every read/list/delete/share/bypass/
    bucket-or-key-changing capability; then real attempts to download, delete, list and shorten
    the lock must all be refused. Any failure turns the job red (after the upload — a locked
    encrypted backup beats none). Files land at `prod/<stamp>/{schema,data}.sql.age`.
  - **Restore:** `scripts/backup-restore-from-b2.mts <key file> [stamp]` with the READ-ONLY key in
    `.env.deploy` (`BACKBLAZE_READ_KEY_ID`, `BACKBLAZE_READ_APP_KEY`, `BACKBLAZE_BUCKET`) → decrypted files in
    `backups/restored-from-b2/<stamp>/`, and it prints each file's lock as B2 reports it. Then load
    them with the restore recipe below.
  - **Run 1 and 2 (2026-11-09): dump OK, B2 refused the key (`401 bad_auth_token`). Measured cause:
    the `B2_APP_KEY` secret is 21 characters; a B2 applicationKey is 31** (`B2_KEY_ID` is the right
    25). The key's NAME, `nightly-backup-writer`, is exactly 21 characters — almost certainly
    the name went into the secret instead of the applicationKey. Founder to re-enter it (or make a new key). **Still unknown:** whether the web UI's
    "Write Only" key type includes `writeFileRetentions` — the next run prints the real list. If it
    does not, a key with exactly `listBuckets, writeFiles, writeFileRetentions` must be minted via
    the API with the master key (plan B, not built). **Until a green run AND a restore drill pass,
    keep running `pnpm backup:prod` by hand before every `migrate:prod`.**
  - **Names, renamed 2026-11-09 (founder: "B2" alone is unclear; one scheme everywhere):** GitHub
    secrets `BACKBLAZE_KEY_ID`, `BACKBLAZE_APP_KEY`, `BACKBLAZE_BUCKET` (write-only key) replace
    the `B2_*` ones above; `.env.deploy` holds `BACKBLAZE_READ_KEY_ID`, `BACKBLAZE_READ_APP_KEY`,
    `BACKBLAZE_BUCKET` (read-only key). KEY_ID = B2's "keyID" (25 chars); APP_KEY = its
    "applicationKey" (31 chars, shown once) — never the keyName.
  - **Run 3 (2026-11-09, `b37c748`): the key signs in — and the web UI's "Write Only" key is NOT
    write-only.** Measured capabilities: `writeFiles, writeFileRetentions, listBuckets, deleteFiles,
    bypassGovernance, writeFileLegalHolds, writeBucketRetentions, writeBucketEncryption,
    writeBucketLifecycleRules, writeBucketReplications, writeBucketNotifications, writeBucketLogging`.
    The compliance lock stops `deleteFiles` for 30 days, but after that the key could delete, and
    `writeBucketLifecycleRules` could add a rule that deletes old files automatically. The check
    failed as designed. Two script fixes: the capability check is now an ALLOW-list
    (`writeFiles, writeFileRetentions, listBuckets, listAllBucketNames`) — the old deny-list had
    missed `writeBucketLifecycleRules`; and a capability failure no longer skips the upload (run 3
    uploaded nothing). **The key must be made by `scripts/b2-create-backup-key.mts`**, which the
    FOUNDER runs in his own terminal with a freshly generated master key (typed in, never saved):
    it creates `writeFiles + writeFileRetentions` restricted to the bucket, signs in with the new
    key to confirm, and prints it for the GitHub secrets.
  - **Scheduled run 2026-11-09 09:04 UTC (`feddc1e`): FIRST REAL BACKUP IN B2, RESTORE PROVEN.**
    Uploaded `prod/2026-11-09T09-04-46/{schema,data}.sql.age` (540 KB + 4.2 MB), compliance-locked
    until 2026-12-09. Probes with the write key: download 401, list 401, shorten-lock 403, and
    **delete 401 `access_denied` although the key HOLDS `deleteFiles`** — the lock itself refused
    it, which proves the lock rather than the capability. Job red only on the allow-list (the extra
    capabilities above). **Restore drill (same day):** `backup-restore-from-b2.mts` with the read key
    downloaded, sha1-checked and decrypted both files (lock read back: compliance until
    2026-12-09); loaded into a throwaway local stack (`project_id = "restore_drill"`, ports 553xx,
    torn down after, decrypted copy deleted) — schema then data in ONE transaction with
    `session_replication_role = replica`, zero errors. **Per-table row counts vs live prod, read-only:
    87/87 tables identical, 1,236 = 1,236 rows** (auth.users 13, orgs 9, org_members 30, profiles 13).
    **Restore gotcha:** the data dump includes `storage.*` rows, so the target's STORAGE (and auth)
    service must be as new as prod's — the CLI's bundled storage v1.65.1 lacks
    `storage.buckets.versioning_status` and the load fails. Pin the drill stack to prod's versions by
    writing `supabase/.temp/storage-version` (prod: `curl https://<ref>.supabase.co/storage/v1/version`
    → v1.89.13) and `gotrue-version` (`/auth/v1/health` with the anon key → v2.197.0) before
    `supabase start`. A fresh cloud Supabase project needs none of this.
    **The drill recipe as run (so the next drill need not rediscover it):** (1) a scratch folder
    OUTSIDE the repo, `supabase init` there, then in its `config.toml` set `project_id =
    "restore_drill"` and move every port to 553xx (api 55321, db 55322, shadow 55320, pooler 55329,
    studio 55323, smtp 55324 …) so it cannot collide with the dev stack; (2) write the two
    `.temp/*-version` files above; (3) `supabase start --workdir <folder> -x studio`; (4)
    `backup-restore-from-b2.mts <key file>` (the founder's key path, read by path, never pasted);
    (5) pipe `schema.sql` into the drill db with `cat … | docker exec -i <db container> psql -U
    postgres` (stdin, not `\i` — the file is on the host), then `data.sql` wrapped as `begin; set
    session_replication_role = replica; … commit;`; (6) count rows with exact `count(*)` per table
    on both sides (prod read-only via the pooler) — not `n_live_tup`; (7) teardown with **`supabase
    stop --no-backup --project-id restore_drill`** (a plain `supabase stop --workdir` LEFT the
    containers and volumes running — confirm 0 `restore_drill` containers after) and delete
    `backups/restored-from-b2/`.
  - **2026-11-10: EXACT KEY IN, JOB GREEN.** `b2-create-backup-key.mts` (run with the master key,
    which was then regenerated — the old one now answers 401) made `github-backup-writer-exact`:
    `writeFileRetentions, writeFiles`, restricted to the bucket. The founder put it in GitHub's
    `BACKBLAZE_KEY_ID`/`BACKBLAZE_APP_KEY` and deleted the web-UI `github-backup-writer` key.
    Manual run `42768540691`: **all 11 checks PASS** — `prod/2026-11-10T06-26-56/` uploaded,
    locked until 2026-12-10; download 401, delete 401, list 401, shorten-lock 403. Keys in B2 now:
    `github-backup-writer-exact` (GitHub) and `restore-reader` (founder's `.env.deploy`). The
    master key is not kept anywhere — regenerate it on the B2 website only to mint a new key.
  - **2026-12-04 (Opus): UPLOADED FILES (Supabase Storage) — BUILT, first run PENDING** (docs/28 F1, B.4b rank 2).
    **Measured on prod before choosing:** 5 buckets, all private (`cls-exams`, `cls-materials`, `cls-submissions`,
    `syn-exports`, `vm-images`); **19 files, 2,284,898 bytes** (vm-images 13 / 1.96 MB, syn-exports 6 / 0.32 MB, the
    three classroom buckets empty); no delete markers or versioned rows; every eTag a plain md5; some names hold
    characters Windows refuses. **So: a FULL copy every night** (30 locked nights ≈ 70 MB of B2's free 10 GB);
    `MAX_TOTAL_BYTES` (300 MB) stops the job loudly before that stops being true.
    **How the files are read — one NEW GitHub secret, and why:** the DB connection alone cannot reach the bytes
    (they sit behind the Storage API; prod has no `pg_net`/`http` extension and no JWT secret exposed as a setting —
    measured). So `PROD_SUPABASE_BACKUP_SECRET_KEY` = a dedicated new-style Supabase **secret key** named
    `github-storage-backup` (Settings → API Keys), NOT the legacy `service_role` JWT: the legacy key can only be
    revoked by rotating the JWT secret, which would break view-as tokens and sign everyone out; the named key is
    deleted on its own with no side effect. Marginal power over what GitHub already holds (the DB password): Storage
    read/write. The LIST of files comes from `storage.objects` over the DB connection — exactly the rows the restore
    drill checks against.
    **How it works:** `scripts/backup-storage-to-b2.mts`, a step in `backup-b2.yml` after the DB upload
    (`if: !cancelled()`, so one half failing never costs the other its night; the DB half is unchanged). Downloads
    every file, checks each against prod's own size + md5 (eTag), packs `manifest.json` + `files/000001…` (numbered
    names: unpacks on any OS, a listing shows nothing; the manifest maps number → bucket/name/size/sha256/md5),
    age-encrypts to `scripts/backup-recipient.txt`, uploads **`storage/<stamp>/storage.tar.age`** with the same
    write-only key and 30-day compliance lock (that key's limits stay proven nightly by the DB half). Log: counts and
    byte totals only. `--dry-run` on the PC packs without uploading (local run 2026-12-04: 19/19 files matched prod,
    tar 2,314,240 bytes).
    **Restore:** `backup-restore-from-b2.mts` now also fetches the newest storage backup (or `--storage-stamp`),
    decrypts, unpacks to `backups/restored-from-b2/storage-<stamp>/` and runs `scripts/storage-backup-check.mts`
    (docs/28 B.6 "Storage restore"): A every manifest file present with its sha256; B every prod `storage.objects`
    row older than the backup has its file with prod's size + md5 (newer/deleted rows reported, not failures); C 3
    random files freshly downloaded from prod match the RESTORED bytes. Proven locally on the dry-run tar: clean copy
    all PASS; with every file's first byte flipped, A and C FAIL (the first version of C compared the manifest, not
    the file — this control caught it).
    **Upload retries (2026-12-05):** scheduled run `47303019754` died on `503 service_unavailable no tomes available`
    (B2's transient "pod full"; a manual re-run passed). `b2.mts` `uploadLocked` (both halves) now retries 408/429/5xx
    and dropped connections up to 5 times (2/4/8/16 s), with a FRESH upload URL each time as B2 requires; any other
    answer fails at once. The write key cannot list, so a connection dropped AFTER B2 stored a file can leave a second
    identical locked version — accepted, harmless. Tested against a fake server (503 → drop → OK on attempt 3; 401 → 1 attempt).
  **Lesson:** flipping a repo public changes the exposure of EVERY workflow
  output (artifacts, logs), not just the code — re-audit workflows whenever
  visibility changes.
- **RESTORE REHEARSED AND PROVEN, 2026-09-01/02** — the deliverable item 2
  actually asked for, not just the dump script. Restored the tested backup
  artifact's `schema.sql` + `data.sql` into a real throwaway Supabase
  project (founder-created, `us-east-2`, deleted after). Both files applied
  cleanly (`data.sql` loaded inside a transaction with
  `session_replication_role = replica` set, so triggers/FK checks didn't
  fire mid-load — the standard technique, stronger than pg_restore's
  `--disable-triggers` since it's role-scoped rather than per-table).
  **Verified with real row counts, not `pg_stat_user_tables.n_live_tup`** —
  that statistics column read 0 on every table checked immediately after
  the load, because autovacuum/ANALYZE hadn't run yet; trusting it would
  have been the exact vacuous-test trap this doc already warns about
  elsewhere. A direct `select count(*)` against `orgs`/`org_members`/
  `profiles`/etc. showed real numbers matching the platform's known state
  (**profiles: 12** — the exact account count CLAUDE.md's own history
  cites repeatedly). Restore capability is proven working, not assumed.

## Recovery playbook

- **Bad code deployed:** `git revert <sha>` + push → CI redeploys the fix.
  Or redeploy the previous build from the Vercel dashboard instantly.
- **Bad data change:** restore from the newest `backups/<ts>/` — schema via
  `psql < schema.sql` into a fresh project if catastrophic, or surgically
  extract the affected rows from `data.sql`. Data-only restores may need
  `--disable-triggers` (circular FKs).
- **Lost credentials:** `.env.deploy` is the one irreplaceable local file
  (docs/09) — keep a copy in a password manager.
- **Suspected tenancy leak:** treat as an incident — verify with the RLS
  suite + a live probe as a signed-in anon client before and after any fix.

## Continuity (picking up fresh)

CLAUDE.md (state log + model-choice rule) → docs/03 (conventions) →
docs/09 (fresh-session starter) are the read-first chain. The sample module
is the copy-me template. The founder's walkthroughs (docs/11 + in-app Help)
are the acceptance tests: after any significant change, the affected
walkthrough must still be followable step-by-step — and updated in the same
commit when the UI changes.

**One-time per clone: `git config core.hooksPath .githooks`.** Wires up the
pre-push hook (item 10, decided 2026-09-23) that runs the test-count ratchet
+ typecheck before a push leaves the machine — the only thing catching a bad
push locally today, since master currently has no branch protection at all
(item 3). Not automatic: git does not pick up a tracked hooks directory on
its own, and this setting is per-clone local config, not something a commit
can carry for you.

## Known risks & pre-launch checklist (2026-07-10 review)

Found in a deliberate "what haven't we thought of" pass; ordered by urgency.

0. ~~**Branch protection is configured but NOT blocking (observed 2026-08-03).**~~
   **CLOSED 2026-09-23 — item 10 has the decision and the reasoning; nothing
   left open here.** Turns out to be moot in the way this item feared, not the
   way it hoped: by the time the decision was made, the rule wasn't advisory
   any more, it was **gone** (item 3's correction). Decided: stay dropped for
   solo work, with a local pre-push hook (`.githooks/pre-push`) as the real
   substitute, and a recorded trigger for when to revisit (a second
   collaborator joining) — full account in item 10.

1. **Supabase free-tier auto-pause (availability landmine) — MITIGATED, UptimeRobot has been
   live since 2026-08-31** (predates this note being updated; docs/18 item 1 has the detail).
   Free projects PAUSE after ~7 days without activity; a real UptimeRobot monitor pings the
   site every 5 min (touches the DB → counts as activity, and doubles as downtime alerting),
   confirmed 100% uptime. The Hetzner worker's own heartbeat is still a later-phase addition,
   not required for this mitigation to hold today.
2. **No monitoring at all — DONE 2026-09-06 (docs/18 item 1).** Both UptimeRobot (since
   2026-08-31) and Sentry (account created, DSN live in Vercel, delivery verified via a real
   accepted test event) are live. Errors and downtime are no longer invisible.
2a. **VERCEL SILENTLY BLOCKED EVERY DEPLOYMENT FROM 2026-09-01 17:35 THROUGH 2026-09-02
   11:49 — found and fixed 2026-09-02.** Cause: the git commit author email
   (`jasonartisenergy@gmail.com`, this machine's global git config) didn't match the Vercel
   team owner's registered email (`jasonartisenergy1@gmail.com`, one character different) —
   Vercel enforces this match even for CLI/token-based deploys (`vercel deploy --prebuilt`),
   not just its own git-integration auto-deploys, because the CLI still attaches git commit
   metadata that the same protection checks against. **Every affected deployment showed
   `state: BLOCKED` in Vercel's own API — not `ERROR`, not `CANCELED` with a clear reason — the
   GitHub Actions job just reported `conclusion: cancelled` with no explanation printed
   anywhere in the CI log.** Confirmed via `GET /v6/deployments` directly, since neither GitHub's
   UI nor the workflow log said why. **Real impact was nil**: every blocked commit in that
   window touched only docs/infra (backup.yml, docs updates), never `apps/web` — so production
   kept correctly serving the last successful deploy the whole time, just not the newest one.
   Fix: `git config --global user.email` changed to match Vercel's registered owner email
   (the smaller, local, instantly-reversible side to fix — not Vercel's account email, which
   would touch login/billing). **Any future push whose commit author doesn't match a Vercel
   team member's email will silently block the same way — check `GET /v6/deployments`'s `state`
   field if a deploy job ever shows `cancelled` with no visible reason.**
3. **Account 2FA.** GitHub, Vercel, and Supabase accounts are the real keys
   to everything (pipeline, secrets, database). Enable 2FA on all three —
   a compromised GitHub account defeats every safeguard in this file.
   **RAISED 2026-09-03, DELIBERATELY DEFERRED (founder's call) — REVISIT WHEN
   THE FIRST REAL CLIENT IS SIGNED, not before.** That's the trigger, same
   shape as other "not worth building ahead of a real need" deferrals in this
   doc set. Confirmed
   along the way: Supabase's dashboard MFA is authenticator-app-only (no
   email option — intentional, email 2FA is the weakest form since a
   compromised email often also unlocks password-reset flows everywhere
   else); GitHub's is currently unconfigured (plain password only). Vercel
   has a team-level "2FA Enforcement" toggle rather than a personal 2FA
   setting of its own (this account signs into Vercel via GitHub SSO) —
   **flagged but NOT tested: enabling it warns that CI/CD tokens belonging
   to users without 2FA stop working**, which would hit the exact
   `VERCEL_TOKEN` this platform's deploy pipeline depends on. If this is
   revisited, enable GitHub's 2FA FIRST, then test a real deploy immediately
   after flipping Vercel's enforcement toggle — don't trust it silently,
   the same lesson as the 2026-09-02 deploy-block incident above.
   **REPO VISIBILITY: PUBLIC, DELIBERATELY, AS OF 2026-09-02 — a cost
   decision, not a security lapse. Read this before ever flipping it private
   again.** Full sequence: found drifted PUBLIC 2026-09-01 (contradicting
   docs/14's "private" claim); verified clean before doing anything — searched
   the FULL git history (not just the current tree) for committed secrets,
   found none (`.env`/`.env.deploy`/`.env.accounts` were never committed at
   any point, only their `.example` templates; no service-role key/GitHub
   PAT/Vercel token/DB password pattern anywhere in any commit) — so the
   original exposure was source/schema/policy visibility only, never a live
   credential leak. Flipped to private (founder-approved) same day. **Then,
   2026-09-02, CI started failing instantly with zero steps run** — GitHub's
   own annotation: *"recent account payments have failed or your spending
   limit needs to be increased."* Checked the real billing page together:
   **$13.45 already charged** for Actions minutes beyond the included
   2,000/month — private repos meter Actions minutes, public repos don't.
   This was NOT primarily caused by that one session's testing (measured:
   only ~35 real minutes run since the private flip) — it's cumulative usage
   across the project's history, most likely from whatever earlier stretch
   the repo was genuinely private before drifting public. **Founder decision:
   revert to public for now** (stops further Actions charges immediately;
   does not undo the $13.45 already billed) **and revisit going private only
   after CI-usage discipline is actually designed**, not before. Flipped back
   to public via the GitHub API same day, confirmed.

   **OPEN, NOT YET DESIGNED — do this BEFORE the next attempt to go private:**
   a concrete plan to keep Actions minutes cheap on a metered private repo.
   Candidates worth evaluating when that session happens, none decided yet:
   - **`paths-ignore` on push triggers for pure docs/markdown changes** —
     today, a docs-only commit still runs the FULL ~15-20 minute suite
     (build + db tests + full e2e), identically to an app-code change. A
     large fraction of this platform's commits are docs-only (journal
     entries, checklist updates); skipping the full suite for those alone
     would likely be the single biggest saving.
   - **Diagnose before re-running.** The 2026-09-02 Vercel git-author
     investigation burned several full pipeline re-runs before reading the
     actual error message via the API — reading first, re-running only once
     confident, would have cost a fraction of the minutes for the same
     answer.
   - **A non-zero but small spending limit** (e.g. $5–10) instead of the
     account default of $0 — turns a hard, confusing instant block into a
     graceful warning with headroom, without writing a blank check.
   - **Batch small doc-only commits** rather than pushing each one
     individually, if that fits how a session is already working — fewer
     pushes, fewer full-suite triggers.
   No monitoring exists for the repo drifting visibility again either way —
   worth a periodic manual check (`GET /repos/jasonartis/Solutions` →
   `"private"`) until real monitoring of account/repo settings exists.
4. **Demo superadmin (FIXED 2026-07-10).** The prod seed had made
   owner@demo.local a platform superadmin guarded by the demo password —
   demoted on prod, and the seed now only grants superadmin locally.
   Rotate the demo password after each testing round (re-seed with a new
   DEMO_PASSWORD).
5. **Vercel Hobby plan prohibits commercial use.** Fine while free/testing;
   upgrade to Vercel Pro (~$20/mo) when clients pay.
6. **Privacy & terms before real users beyond Pozna.** The platform stores
   sensitive-category personal data (dating preferences in modules 1/6,
   student grades in module 2). Before onboarding real singles/students:
   a privacy policy + terms page, and a decision on data-retention wording.
   The authorship-export feature is the portability story; deletion requests
   need a documented process.
   **Two tables the retention wording must explicitly cover (2026-08-09), both
   append-only by design and neither prunable by any api role:**
   `view_as_sessions` and `superadmin_lookup_log` (item 9). They record that a
   person was LOOKED AT, which is personal data about that person even though
   they cannot read it, and a deletion request has to have an answer for them.
   Note the deliberate tension to resolve rather than paper over: **an audit log
   that a deletion request can empty is not an audit log** — the FKs are
   `on delete set null` precisely so the record survives the account, which is
   the shape the answer should probably build on.
   **AND THAT TENSION NOW HAS A DECIDED ANSWER TO BUILD ON (2026-09-11) — see
   [docs/21](21-account-deletion-and-departed-users.md) §7.** Founder decision:
   deletion **detaches the person but leaves a silhouette**; anything a HUMAN did
   that touched someone else is kept (drawings others replied to, safety notes in
   both directions, peer-review comments, human-made assignments), while anything
   an AUTOMATED process derived is deleted. Two states — *departed* (reversible,
   grace period) and *deleted* (irreversible). **This makes a FOURTH owed line
   here, and it is the one a real user is most likely to ask about: "what do you
   keep after I delete my account, and why."** It is also the honest answer to the
   audit-log tension above — the record survives because it is *someone else's*
   record, not because the platform declined to erase.
   **✅ THE DELETION LINE IS WRITTEN (2026-10-07, with the build — docs/21 §7.10).**
   `apps/web/app/privacy/page.tsx` now says how deletion works (self-serve, 30-day
   grace, signing in cancels), what goes (name, email, sign-in, memberships,
   sign-in history) and what stays and why (things others rely on, shown as from a
   former member; an org's own business records). Mechanism only, no org named.
   Still DRAFT copy for founder review, like the rest of that page. The moderator
   line below is still owed.
   **AND A FIFTH, ADDED 2026-09-15 — the numbering collided, so read both.** A
   parallel session recorded a "fourth owed line" for the MODERATOR disclosure
   (docs/20 §10, §16.2) while this entry's fourth is the deletion/silhouette
   line. They are different lines and both are owed. The moderator one follows
   from a founder decision of 2026-09-14: **a delegated moderator can open any
   conversation in the org and every image in it, reported or not, with no log** —
   accepted deliberately, and to be disclosed in the same impersonal wording
   founder decision 7 already chose for superadmin access.
   **Draft all of the owed lines TOGETHER, not one per feature** (docs/20 §21.2):
   the founder's rule is that privacy copy describes the MECHANISM and never
   names an org, so one well-written sentence about what co-members and
   moderators can see may discharge more than one of these — and writing them
   piecemeal is how the page ends up naming Public Square, which he explicitly
   refused.
   Not urgent (there is no
   account-deletion feature yet), but it must ship WITH that feature, not after:
   docs/21 §7.4 notes the mechanism keeps the `auth.users` row rather than
   deleting it, which is exactly the kind of thing a privacy policy must not
   misdescribe.
   **A THIRD IS NOW LIVE AND ITS WORDING IS AN OUTSTANDING OBLIGATION, NOT A
   FUTURE ONE: engagement monitoring phase 1 SHIPPED 2026-08-09**
   ([docs/17](17-engagement-monitoring.md), `20260809010000_login_events.sql`,
   prod-verified). Founder decision, recorded there: no user-facing notice — one
   line under "what we collect", *"authentication events (when you sign in)"*.
   That is proportionate because Supabase already stores `last_sign_in_at` today,
   so the new thing is RETENTION and cross-org aggregation, not a new category of
   data.
   **READ THIS BEFORE ANY REAL USER SIGNS IN.** The previous version of this item
   said that wording was "a PRECONDITION of shipping it, not a follow-up".
   **Phase 1 shipped anyway, and this records that honestly rather than quietly
   relaxing the rule.** The practical exposure today is nil — prod holds 12
   accounts, all demo or the founder's own, of which 7 have never signed in, and
   there is no privacy policy page yet at all (that page is this very item). But
   *(**CORRECTED 2026-09-04: the page now EXISTS** — `apps/web/app/privacy/page.tsx`,
   shipped as go-live item 3 in commit `6033ae9` and linked from the footer. The
   clause above was true when written and is not any more. The obligation is
   therefore no longer "there is nowhere to put the wording" but **"the page is
   live and does not yet carry these lines"** — a concrete edit, not a build.
   **⚠ THAT CLAIM IS ITSELF PROBABLY STALE — MEASURED 2026-09-22, NOT YET
   DECIDED, DO NOT CLOSE OR EDIT THE PAGE WITHOUT THE FOUNDER.** Reading the
   live page rather than this item: `apps/web/app/privacy/page.tsx`'s first
   paragraph says *"We keep track of what happens on the platform — like when
   you sign in and what you do within your organization — to keep things running
   smoothly and to help keep your account safe."* That appears to cover BOTH
   owed lines in substance — phase 1's authentication events ("when you sign
   in") and phase 2's per-org activity ("what you do within your organization").
   It has said so since commit `a0e388a`, **2026-09-02** — which is TWO DAYS
   BEFORE the 2026-09-04 correction above was written asserting the page "does
   not yet carry these lines". So the correction was already wrong when made,
   and this item has since kept an obligation on the open list that may in fact
   be substantively met.
   **What is genuinely missing, if anything, is SPECIFICITY rather than
   disclosure:** the simplified page dropped the 90-day retention figure and the
   "who can see it" paragraph that the longer draft carried
   (`docs/privacy-detailed-draft.md` still has both). Whether the plain sentence
   is sufficient or wants those specifics back is a FOUNDER DECISION — it was
   put to him 2026-09-22 and not yet answered, so nothing has been changed.
   **A SECOND, UNRELATED AND PURELY FACTUAL DEFECT ON THE SAME PAGE:** it still
   renders a banner reading *"DRAFT — for founder review, not yet published or
   linked anywhere"*, and the file's header comment says the same. Both are
   false: `6033ae9` added a `SiteFooter` linking `/privacy` from the
   authenticated app layout and the login page on **2026-09-03**, and the page
   has not been touched since `a881de1`, five minutes earlier the same day —
   which is exactly why the banner was never updated. Every visitor who follows
   the footer link lands on a page telling them it is not published. Removing it
   is arguably a one-line factual correction, but it also reads as declaring the
   policy final, so it was left for the founder rather than taken unilaterally.
   **A THIRD owed line joins the two below the moment ad-hoc visual-messaging
   groups ship** (✅ written and live 2026-10-16 — see below): their pending-invite table stores the email of a person who has
   NO account — no export, no data-browser presence, no deletion route, since
   every one of those keys on a user. See docs/modules/module-4-visual-messaging.md's
   "TWO PRIVACY OBLIGATIONS THIS CREATES" section.)*  But
   the obligation has changed status: it is no longer "write it before you build
   the feature", it is **"the feature is collecting now, so the wording is owed
   before the first real customer account exists."** Do not let the pre-launch
   framing of this checklist hide that one of its items is already accruing.
   **Phase 2 moves the line again:** logging what a person opened and when, per
   org, is materially more than a login timestamp, and that wording must exist
   BEFORE it ships.
   **PHASE 2 SHIPPED TO PRODUCTION 2026-08-21 WITHOUT THAT WORDING — recorded
   honestly, same as phase 1 above, not quietly relaxed.** `20260810010000_activity_events.sql`
   is applied and ~48 `recordActivity()` call sites across all 6 modules are live; capture is
   proven working with one real recorded event. ~~**The obligation is now doubly outstanding**: both
   phase 1's login-timestamp line AND phase 2's per-org-activity line are owed, and there is still
   no privacy policy page of any kind to put either on.~~
   **⚠ CORRECTED 2026-09-22 — THE TWO OWED LINES ARE ALREADY ON THE PAGE, AND HAVE
   BEEN SINCE IT WAS WRITTEN.** This was re-read rather than assumed.
   `apps/web/app/privacy/page.tsx:31-33` says, verbatim:

   > *"We keep track of what happens on the platform — like **when you sign in**
   > and **what you do within your organization** — to keep things running
   > smoothly and to help keep your account safe."*

   That is phase 1 (authentication events) and phase 2 (per-org activity), in the
   plain-language register the founder asked for, describing the MECHANISM and
   naming no org. **So neither line is owed; the debt was discharged by
   `6033ae9` at the moment the page was created, and both this file and
   CLAUDE.md went on asserting it for two and a half weeks afterwards.**
   **The lesson is the one docs/03 already records in another form: a claim that
   something is MISSING needs re-reading before it is repeated, exactly like a
   claim that something is present.** A stale "still owed" is as misleading as a
   stale "done" — it sends a future session to do work that exists, and it
   discredits the rest of the list.
   **What the page genuinely does NOT say is anything about what OTHER MEMBERS
   can see of you.** That is not part of this debt (it is a visibility statement,
   not a data-collection disclosure), but it is now a true and concrete sentence
   thanks to docs/22, and is tracked separately.
   **The THIRD line — the pending-invite address of a person with NO account —
   is DONE: LIVE on `/privacy` since 2026-10-16, founder-approved, shipped WITH the
   feature (docs/25 §11.5) rather than after it.**
 Exposure today remains nil for the same
   reason as phase 1 — the one real captured phase-2 event is a demo account
   (`dana@demo.local`), and prod otherwise holds only the 12 demo/founder accounts already
   described above. **This is the single most concrete "must happen before a real customer"
   item on the whole platform now** — not because it is hard (it is one page and two sentences),
   but because two live features have shipped ahead of it and a third module would make it three.
   Founder's call whether to close it now or keep deferring; not something to start unprompted.
   Unlike the two logs above, the engagement log IS prunable by design (90 days
   raw + a permanent rollup) — a deliberate divergence, see docs/17 §6. **The
   exception turned out NOT to need `SECURITY DEFINER`** (as this item previously
   predicted it would): `public.login_events_prune()` is `security invoker`, takes
   no arguments, and holds EXECUTE for **nobody** — only the table owner, which is
   the role the worker already connects as. So it can never exceed its caller, and
   a future careless `grant execute … to service_role` still fails at the
   privilege layer because that role holds no DELETE. That is a smaller exception
   than this checklist anticipated, and it has had its adversarial review.
   **Raised again 2026-08-10 and explicitly DEFERRED, not forgotten:** offered as a candidate
   quick win (draft a minimal real page now, or just record the wording), the founder chose to
   skip it for this session. Still open, same exposure as stated above (nil today).
   **⚠ CORRECTED 2026-09-23 (staleness audit) — "a privacy policy + terms page" at the top of
   this item, and CLAUDE.md's "terms wording... genuinely open," both read as if nothing has
   been drafted. Not true.** `apps/web/app/privacy/page.tsx` already carries a full DRAFT Terms
   of Service section (short version, acceptable use, no-warranty/limitation of liability,
   changes clause) below the privacy content, on the same page — same status class as the
   privacy wording above it: a prior session's first pass, explicitly not founder-reviewed. Its
   own file header still says "not linked from any nav yet," which is the same stale-banner
   situation already recorded above for the privacy half (the footer DOES link `/privacy` per
   the mechanical-guards section) — left alone for the same reason: fixing it unilaterally would
   read as declaring the terms final, and that is the founder's call. **What's actually open for
   terms: founder review/edit of the drafted wording, then removing the stale banner once
   approved — not "nothing has been written."**
6a. **PRODUCTION POSTGRES TIMEOUTS — measured read-only 2026-08-09, recorded
   because they bound every query the app makes and are invisible locally.** The
   local stack sets none of these, so a query that is merely slow here can FAIL
   on prod:
   - `authenticated`: `statement_timeout = 8s` (per-role, all databases)
   - `anon`: `statement_timeout = 3s`
   - `authenticator`: `statement_timeout = 8s`, `lock_timeout = 8s`
   - `supabase_auth_admin`: no statement/lock timeout of its own, but
     `idle_in_transaction_session_timeout = 60000` and `search_path = auth`
   - cluster default (configuration file): `statement_timeout = 120000`,
     `lock_timeout = 0`, `idle_in_transaction_session_timeout = 0`
   Two consequences already load-bearing: GoTrue's sign-in statement runs under
   the 120-second cluster default, which is why the capture trigger in
   `20260809010000` carries its own `set lock_timeout = '50ms'`
   (PL/pgSQL's `WHEN OTHERS` cannot catch a `query_canceled`, so an unbounded
   lock wait there could have failed the sign-in itself — docs/03's
   "Triggers on `auth.users`"); and an 8-second ceiling on `authenticated` means
   any expensive console/report query must be judged against that, not against
   local behaviour. Re-derive with
   `select * from pg_db_role_setting` joined to `pg_roles`/`pg_database`, plus
   `pg_settings` for the cluster defaults.
7. **Auth email sender.** Supabase's built-in sender is rate-limited and
   spam-prone; before real user onboarding, configure custom SMTP (their
   dashboard supports it) so magic links and confirmations actually arrive.
8. **Automated, tested backups before real/paying customers (founder, 2026-07-27
   — not urgent; no real users yet).** Today prod backups are MANUAL: a
   `pnpm backup:prod` dump taken by hand before each migration. That protects
   migration mistakes (recoverable), but not a bad day between deploys. Before
   real customers depend on the data:
   (a) confirm which Supabase tier prod is on and its automated-backup / PITR
       (point-in-time-recovery) policy — managed daily backups on paid plans,
       PITR on higher tiers — so there's a platform safety net under the manual
       dumps;
   (b) schedule automated daily backups (not only pre-migration ones);
   (c) TEST a restore once on a throwaway project — an untested backup is not a
       backup.
   The routine dev loop is already safe (forward-only additive migrations never
   reset/drop prod; the destructive `db:reset`/`seed` are local-only and guarded
   — see "Low-context assistant protections" below); this item upgrades
   "recoverable by discipline" to "recoverable by tested automation."

9. ~~**Superadmin lookup log — MUST exist before the first paying customer**~~
   **DONE 2026-08-07/08** — migration `20260807010000_superadmin_lookup_log.sql`,
   built with the full docs/03 #12 rhythm (draft → three-lens adversarial review →
   findings applied → 11 RLS tests → live round-trip verification → docs). Both
   Owner Console tools now write one row per real lookup; the failure to write is
   badged on screen rather than swallowed. Detail → docs/15's 2026-08-07/08 entry.
   **The structural point that made this urgent is now satisfied and cannot be
   re-satisfied later: the log covers everything from this date forward.**

   **What it does NOT do, deliberately, so nobody assumes otherwise:**
   - **No module-rank read arm.** The appointment rule, applied honestly to rows
     whose actor is always a platform superadmin, admits nobody — a superadmin is
     OUTSIDE every module ladder, not at the top of one. Writing the arm anyway
     would INVERT the hierarchy, because `module_position_rank` returns 0 for
     unmapped pairs and never null, so every rank-1 holder would outrank the
     operator. See docs/03's "unranked ≠ rank 0" rule.
   - **No org-admin arm** (unlike `view_as_sessions`), because a tenant read would
     republish operator activity into every tenant's audit view — the exact
     objection the separate table exists to dissolve.
   - **No subject arm.** Reading BY TARGET is §8.1 point 6's still-open
     notify-the-target question. One table, two features; the second is not built.

   **ALSO OPEN, and created BY this build rather than inherited: THE LOG HAS NO
   RETENTION POLICY, and by design nothing can prune it.** Append-only is
   enforced at the grant layer — no role holds DELETE — so the table can only
   ever grow, and trimming it would take a deliberate migration or a
   `postgres`-level job. That is the right default for an audit log and it is
   not urgent operationally (one operator, a handful of rows per session), but
   two things follow that should be decided rather than drifted into:
   - **It is PERSONAL DATA about the subject** — "a superadmin looked at this
     person, on this date" — so it belongs in item 6's data-retention wording
     below, and it is disclosable in a subject-access request (which is exactly
     why the data browser surfaces it rather than omitting it).
   - **Widening either CHECK later gets more expensive as it grows** — see
     docs/03's `not valid` + `validate constraint` rule, which exists because a
     full-table validation scan on a never-pruned log is free today and an
     outage after years of history.

   **FOUNDER DECISION, 2026-08-10: each superadmin should read their own lookups
   and those of superadmins "lower" than them** — the founder's words: "consistent
   with the way we handle similar items," i.e. the same appointment-rule/hierarchy
   shape used everywhere else on the platform (reads flow down a ladder, never up;
   docs/15 §"the founder's visibility principle").

   **NOT IMPLEMENTED, and deliberately so — this is a decision recorded ahead of
   need, not a build.** There is exactly one superadmin today, so there is nothing
   to rank and no second reader this policy would affect yet (extract-don't-
   speculate, docs/00). It is also missing the one thing the decision itself
   presupposes: **superadmins have no ordering today.** `is_superadmin` is a flat
   boolean on `profiles` — no rank column, no appointment-chain, no seniority
   field. So "lower than them" has no referent yet, and the concrete policy cannot
   be written from this decision alone. **Before this can become a migration, a
   second, narrower decision is needed: what determines "lower"** — candidates are
   appointment order (whoever granted `is_superadmin` outranks whoever they
   granted it to, mirroring the appointment rule exactly), an explicit rank/seniority
   column, or something else. Surface that question again the day a second
   superadmin is actually being appointed, since it's unanswerable in the abstract
   and cheap to answer with a real second operator in front of you.
   "A second superadmin" remains the trigger for revisiting this policy — now to
   implement the decision above, not to make it.

10. **What should actually gate `master`? — investigation DONE 2026-08-28, the
    decision itself still OPEN (raised 2026-08-07; NOT launch-blocking, but
    decide it deliberately rather than by habit).** Every direct push prints
    `Bypassed rule violations for refs/heads/master: Required status check
    "check" is expected.` — and the balance behind that is now fully examined,
    not just theorized about.

    **CORRECTED FACT (2026-08-28): this is CLASSIC branch protection, NOT
    GitHub's newer Rulesets feature** — the previous version of this item had
    that backwards. Confirmed two ways: `GET /repos/.../rulesets` returns an
    empty array (no rulesets exist on this repo at all), while
    `GET /repos/.../branches/master/protection` (the classic API) returns the
    full configured rule. This matters for the options below, not just as
    trivia: classic protection has one blunt `enforce_admins` on/off switch
    covering every rule at once, where rulesets support scoped bypass lists
    (e.g. "this app bypasses, this team doesn't") and path-filtered rules
    (e.g. "require a PR only under `supabase/migrations/`"). **The
    `supabase/migrations/`-only-PRs option below is not available under the
    current classic-protection setup — it would require migrating to a
    ruleset first.**

    **Access is no longer blocked.** Read via the GitHub REST API using Git
    Credential Manager's cached OAuth token — the same credential that lets
    `git push` work without prompting, extracted with
    `printf 'protocol=https\nhost=github.com\n' | git credential fill`. No
    `gh` install and no dedicated PAT needed for reading. (Only reads were
    performed; whether that same token can WRITE a settings change, e.g. via
    `PATCH .../branches/master/protection`, is untested.)

    **Established facts, confirmed against the real config, not re-derived:**
    (a) `required_status_checks`: one check named `check` (GitHub Actions app
    id 15368), `strict: false` (does not require the branch to be up to date).
    `is expected` in the push message means "no result reported for this
    commit yet", not "failed".
    (b) **A required status check can NEVER be satisfied by a direct push,
    structurally.** The `check` job is triggered BY the push (`on: push:
    branches: [master]`), so at rule-evaluation time the commit has zero status
    results and the rule is violated by construction. Required checks are a
    PULL-REQUEST mechanism. So this is not drift — the rule is doing the only
    thing it can do in a push-to-master workflow.
    (c) **Production is not at risk either way:** `deploy` has `needs: check`
    (item 1 above). The exposure is that a RED COMMIT CAN LAND ON MASTER — it
    just never deploys.
    (d) The rule is not inert everywhere: it would genuinely block merging a PR.
    Only the direct-push path can do nothing with it.
    (e) **No PR review requirement is configured at all** (no
    `required_pull_request_reviews` key in the response) — so today, even a PR
    could be merged with zero review. Worth knowing before costing the "adopt
    PRs" options: PRs alone add no review gate unless one is added at the same
    time.
    (f) **`enforce_admins.enabled: false` is the single mechanism behind every
    bypass** — confirmed in item 3 above, it is not separate from the
    status-check bypass, it is the SAME flag exempting an admin from
    everything configured on this branch (status check, force-push block,
    deletion block alike).
    (g) **There is exactly one collaborator on the repo: `jasonartis`
    (the founder), with `admin` role.** No second human account, no bot
    account, no service account exists today.
    (h) **Claude Code pushes authenticate as that same founder credential** —
    Git Credential Manager's cached OAuth token, the founder's own GitHub
    login. There is no separate "AI agent" identity on GitHub with its own,
    possibly narrower, permissions; a push made through Claude Code and a push
    typed by hand bypass the same rules for the same reason, because they are
    the same account. Narrowing what Claude Code can bypass, without
    narrowing the founder's own pushes too, is not possible with today's
    single shared credential.
    (i) The real cost today is a false signal in two directions — the repo
    settings imply master is gated when the path actually used bypasses them,
    and every push prints an alarming line that is always benign. **A warning
    you always ignore has stopped being a warning**, which is the same failure
    this document's other guards exist to avoid.

    **What the review must actually answer** — the question is a BALANCE, not a
    toggle, which is why it is a review and not a one-line fix:
    - Should an AI agent hold bypass rights on `master` at all? Per fact (h)
      above, this is really "should pushes made through Claude Code bypass CI
      the same way my own manual pushes do" — there is no separate credential
      to answer differently for, unless one is created (e.g. a scoped PAT
      issued to Claude Code specifically, held by a non-admin account).
    - Is red-on-master acceptable given a solo founder (fact (g): literally no
      one else could be blocked by a stricter rule today) and a `needs: check`
      deploy gate? (Recovery is one more commit; the cost is a confusing
      history and a broken starting point for the next session.)
    - Options, now costed against the corrected facts above: **drop** the
      required-check rule as misleading (cheapest, changes nothing about risk,
      just stops the false signal); **turn `enforce_admins` on** (blocks EVERY
      direct push, including the founder's own, until CI has run — forces a
      PR-based workflow for literally everything, a real workflow change for a
      one-person repo); **migrate to a Ruleset** to get path-scoped PRs
      (`supabase/migrations/` only) with everything else still direct-pushable
      — the only option that gets selective gating, but is new surface area to
      configure and verify; **adopt PRs wholesale**, which per fact (e) needs
      an explicit review requirement added too or it gates nothing meaningful;
      or **keep the status quo and formalize the pre-push local verification**
      sessions already do by hand as an actual pre-push git hook (ratchet +
      typecheck), costing nothing in GitHub config.

    **This item ends in a SHIPPED PROCESS, not a memo.** Deliverables: (1) the
    facts above confirmed against the real ruleset — DONE 2026-08-28, (2) a
    recommendation with its trade-off stated, (3) the founder's decision
    recorded here as a dated entry, and (4) the change actually made —
    settings, workflow, hook, or CONTRIBUTING note as the decision requires —
    plus whatever this document and CLAUDE.md must say afterwards. Steps 2-4
    still need the founder.
    Either provision a PAT with repo-admin scope into `.env.deploy` (same
    pattern as `VERCEL_TOKEN`, and note it widens what a session can do to the
    repo — that trade-off is itself part of this item's question), or the
    founder makes the change in the web UI from the recommendation. Do not start
    this one expecting to finish it from the terminal alone.

    **Model:** Opus tier — cross-cutting process/infra design touching the one
    inference every session relies on ("READY proves CI was green"). Not Fable:
    no novel RLS/trigger mechanism is involved. The mechanical follow-through
    once the decision is made (workflow edit, hook, docs) is Sonnet work.

    **DECIDED AND SHIPPED 2026-09-23 (Sonnet session, founder-approved
    scenario-by-scenario before any change was made).** Before implementing,
    re-checked the GitHub API rather than trusting the 2026-08-28 facts above
    as still current — good thing: **branch protection on master is gone
    entirely**, not merely bypassed for admins (item 3's correction has the
    measurement). That changed the question: "drop the required-check rule"
    (option A below) was already true with nothing to do, and the founder's
    original "2+ people" framing ("the bypassed rule doesn't protect a second
    person either") turned out to understate it — there currently isn't even
    a bypassed rule for anyone, admin or not, to protect against.
    **Decision: stay on the cheap end for solo (A, already true, nothing
    to configure) + add a real LOCAL substitute (D)** — a tracked pre-push
    hook (`.githooks/pre-push`, wired via `git config core.hooksPath
    .githooks`) running the same test-count ratchet + typecheck CI runs,
    so a bad push is caught before it lands on master even though nothing
    on GitHub's side does that today. **Explicitly rejected for now:** B
    (`enforce_admins` on) — as configured today it would block every direct
    push including trivial ones, since the required check structurally can
    never have a result before a push lands (fact (b) above); C (migrate to
    a Ruleset scoping PRs to `supabase/migrations/` + add a review
    requirement) — the real safety net for migrations is already the
    docs/03 #12 adversarial-review rhythm, and a solo founder reviewing
    their own PR wouldn't add much on top of that.
    **THE TRIGGER TO REVISIT, recorded so a future session doesn't have to
    re-derive the reasoning: a second collaborator joining.** Two things
    stop being true the moment that happens: (1) the pre-push hook only
    protects pushes made from a machine that has it installed and configured
    — it is not enforcement on anyone else, so it needs to move back into a
    real GitHub-side gate; (2) PR review stops being theater — a second
    engineer's review of a migration is a genuinely independent check (the
    kind that would have caught, not just detected after the fact, the
    docs/03 #27 privilege escalation), unlike self-review. At that point
    option C — a Ruleset with a real review requirement, scoped at least to
    `supabase/migrations/` — is very likely correct; it wasn't built now on
    purpose (extract-don't-speculate: there's no second collaborator to
    build it against or verify it with yet, same shape as the deferred
    second-superadmin item above). **Do not build a "solo vs. team" switch/
    config flag speculatively ahead of that trigger** — the founder raised
    this option directly and it was talked through: the "team" side isn't a
    boolean, it's a different GitHub mechanism (Ruleset vs. classic
    protection) that can't be meaningfully verified without a real second
    collaborator to exercise it against, so building it now would be
    unverified scaffolding, not a working switch. The only thing worth
    persisting ahead of time is this paragraph.

## Low-context assistant protections (2026-07-10)

Guards against well-meaning but confused sessions (any AI, any tool):

- **No standing prod link.** The repo is deliberately NOT linked to the prod
  Supabase project, so `supabase db reset --linked` cannot wipe production.
  Prod operations go through explicit scripts only: `pnpm migrate:prod`
  (apply migrations), `pnpm backup:prod` (dump), `pnpm worker:prod` (run the
  worker). Never re-link (`supabase link`) — if a session does, unlink after.
- **Migrations are append-only (CI-enforced).** Editing or deleting an
  existing file under `supabase/migrations/` fails CI — fix forward with a
  new migration.
  **⚠ BUT "FIX FORWARD" SOMETIMES CANNOT WORK, AND THE ESCAPE IS CHEAPER THAN THE
  DOCS IMPLY (measured 2026-10-07 from this repo's own history).** A new migration
  cannot rescue an earlier one that **raises at apply time**, because the failing
  file runs first and `supabase start` / `db push` dies before reaching yours —
  which is exactly what `20260928010000` did when its assertion block met an empty
  database, killing CI on four consecutive commits including another session's.
  In that situation the broken file genuinely must be edited.
  **The cost of doing so is ONE red CI run, not a permanent penalty.** The guard
  (`ci.yml:43`) diffs only `${{ github.event.before }}..${{ github.sha }}` — the
  commits in THAT PUSH — so the push carrying the edit goes red and the very next
  push is clean. Proven: `4f8831c` (the edit) red at 05:15, `3497e33` (next push)
  green at 05:16, 2026-09-29.
  → **So: edit the file, take the one red run, move on.** Do NOT build a
  guard-exception mechanism for this — one was designed and founder-approved on
  2026-09-29 and proved unnecessary, because the fix landed this way instead. Do
  NOT reach for `--no-verify` (standing rule: skipping hooks needs the founder to
  ask). And note the red run blocks `deploy` (`needs: check`), so production keeps
  serving the previous build until the next green push — which is the safe
  direction, not an outage.
- **Test-count ratchet (CI-enforced).** If the e2e or RLS test count drops
  below `tests-floor.json`, CI fails. Deleting or weakening a test to get a
  green build is never the fix; the founder approves any deliberate lowering.
  When ADDING tests, raise the floor in the same commit.
  **THAT INSTRUCTION WENT UNFOLLOWED FOR A LONG STRETCH AND NOTHING NOTICED —
  found and corrected 2026-09-14 (`1f0d010`).** The floor read `rls 135 / e2e 51`
  while the suite stood at `200 / 52`: **65 tests of slack**, meaning every test
  added since the floor was last touched could have been deleted with CI staying
  green. A ratchet with that much slack is decoration, not a safeguard.
  **The reason it drifted invisibly is structural, and worth fixing properly:
  CI asserts `count >= floor`, so ADDING tests without raising the floor can
  never fail.** The rule above is therefore unenforced by construction — it
  relies entirely on each session remembering. **An `==` check would catch it**
  (the floor is already defined as the EXACT count, so equality is the intended
  invariant), at the cost of failing every legitimate test-count change until the
  floor is updated in the same commit — which is precisely the behaviour the rule
  asks for. **Not changed unilaterally: it is a shared-pipeline change and a
  founder call.**
  **Both counters are ANCHORED, and the RLS one only became so on 2026-08-04
  (founder-approved).** It had been a bare `grep -c "it("`, which matched every
  line containing that substring — including every `.limit(` call, of which the
  suite has dozens — so it was never a test count: the day it was found, the real
  count was 90 and the ratchet measured 105. That is worse than no counter,
  because deleting real tests could be masked by unrelated `.limit()` churn while
  a pure refactor removing `.limit()` calls could fail CI having deleted nothing.
  It is now `grep -cE "^[[:space:]]+it\(" packages/db/src/rls.test.ts`, the floor
  is the EXACT count (no slack is needed once the metric is precise), and both
  halves count only real test declarations. If a legitimate reorganisation ever
  lowers the count — folding several `it()` into one `it.each`, say — that is a
  deliberate lowering and needs founder approval like any other.
  **A COUNT IS THE WRONG METRIC FOR SOME CHECKS, so 2026-08-09 added a second
  half (founder-approved): `tests-floor.json.requiredFiles`.** The two counters
  watch two files. The schema-coverage checks —
  `packages/db/src/data-browser-coverage.test.ts` and
  `packages/db/src/rank-admission.test.ts` — are ONE `it()` each, because their
  work is a sweep rather than a list of cases. A floor of 1 on those would be
  theatre; deleting either file outright tripped nothing at all. CI now fails if
  any listed path is missing **or merely UNTRACKED**, and the untracked half is
  the load-bearing one: `docs/rank-admission-map.md` is a vitest file snapshot,
  and vitest WRITES a missing snapshot rather than failing (outside `CI=true`),
  so an uncommitted map passes locally while defending nothing. Removing an entry
  from `requiredFiles` is a founder decision, exactly like lowering a floor.
- **When a guard blocks you, the guard is right.** Stop, report, and ask —
  do not work around CI, markers, or protections.
- **Edit sources, not derivatives:** module UI lives in `modules/<key>/ui`
  (the `apps/web/.../m/<key>` files are one-line wrappers); assembled
  migrations come from `schema-draft.sql` + `schema-fixes.sql`; never commit
  `.env*` or anything from `backups/`.

## Addendum 2026-10-22 (item 1, CI): packages/db test files now run SERIALLY

`packages/db/vitest.config.ts` sets `fileParallelism: false`. **Why:** every db test file shares ONE database and several (pending-invites, pending-invites-chat, account-deletion, org-delete) COMMIT real rows (users, orgs, org_members) before cleaning up. rls.test.ts's "CI-ORDER GUARD" snapshots the whole `org_members` table and asserts it unchanged at the end of its block, so any OTHER file committing a membership row while that block ran failed it at RANDOM. Seen 2026-10-20: CI red ("28 rows vs 44"), green on the same sha when re-run, and every deploy blocked behind it. Serial files make the guard meaningful and also removed the "5s timeout under parallel load" flakes the pending-invites files hit. **Cost:** about 57 s -> 119 s for the suite (471 tests). **If a db test file needs to be fast again,** scope its org_members writes to a throwaway org inside `sql.begin` ... rollback (as sd-self-rejoin / sd-hardening / insert-pins-other-modules do) instead of re-enabling parallelism.

## PLANNED 2026-11-09 → docs/28 B.8 (founder request 2026-10-22) — offsite snapshot zips. Planned, NOT built.
**→ The plan is in [docs/28 B.8](28-vendor-accounts-and-evacuation-plans.md)** (founder decisions Q5–Q7, 2026-11-09): both files encrypted with `age` to the B2 backup key, on a USB stick kept at home plus a cloud drive, made automatically and copied monthly, restore drilled every 3 months. The text below is the original request, kept as written.

**The request:** add to the backup system (`scripts/backup-envs.ts`, `scripts/prod-backup.ts`) a run that creates (1) a zip of the entire platform and (2) a zip of all the `.env` files, which the founder will copy to another drive "every once in a while".
**Why it was asked:** the repo, the working copy and `env-backups/` all sit on ONE portable SSD (`D:` is a Samsung T5 over USB), so `env-backups/` only protects against an accidental edit or delete, not against losing or failing the drive. The production database already has an off-machine copy (`.github/workflows/backup.yml`, nightly) and the code has GitHub, but the credential files exist nowhere else, and the founder has no password manager.
**Next step is a PLANNING session with the founder** — nothing has been decided (what the platform zip contains, whether the env zip is encrypted and how the passphrase is kept, where the copies go, how he is reminded, how a restore is tested). Do not implement until that plan exists.
**Facts measured 2026-10-22, as inputs only:** 484 tracked files, about 7.5 MB uncompressed; `.git` about 50 MiB; the six real credential files total about 11 KB; production DB dumps in `backups/` are 30 folders, about 88 MB; **inside Git Bash `tar` is GNU tar 1.34, which cannot write zip** (Windows' own `C:\Windows\System32\tar.exe` can); 7-Zip is not installed; the other drives are `C:` (internal), `E:` (a Kingston USB stick) and company network shares (not for credentials).
