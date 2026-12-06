# Handoff 2026-12-05 — close the generic `lead` LOW (fresh chat, **Opus**)

Why Opus: a change to `module_roles_guard_hierarchy` in `supabase/migrations/` (CLAUDE.md "Model choice"). Fable not
needed: one conjunct in an already-reviewed guard. Founder decided **2026-12-04/05: "Yes to fixing lead"**.

Source: [fable-review-2026-11-12.md](fable-review-2026-11-12.md) §8 LOW; the guard as it stands after
`20261204020000_module_roles_grantee_member.sql` (journal 2026-12-04).

## The problem, as a scenario

Charlie is the Visual Messaging admin (rank 3) in an org but not an org admin. Visual Messaging's real roles are admin,
moderator, member. Through the API (not the app, whose members page only offers manifest roles) Charlie inserts a
`module_roles` row giving Bob the role `lead`. `module_position_rank`'s generic fallback ladder ranks `lead` 2
(`director`/`coordinator`/`lead`/`position` = 4/3/2/1 in EVERY module), so Bob can now grant moderator himself, under a
title no screen shows or offers to remove. Downward delegation, not escalation (Charlie could make Bob a moderator anyway),
so LOW — the harm is hidden authority the UI cannot see.

Measured 2026-12-05: no module manifest declares any of the four generic words (`packages/platform/src/modules.ts`: stub
user/admin, synagogue maker/viewer, classroom student/ga/professor, matchmaking single/matchmaker/admin, nail-salon
admin/manager/cashier/worker/customer, speed-dating admin/organizer/host/participant, vm admin/moderator/member, sample
manager/member); prod holds **0 of 32** grants using them; the local seed has none.

## Paste-ready prompt

You are Opus. Task: close the generic-`lead` LOW from docs/history/fable-review-2026-11-12.md §8, per
docs/history/handoff-2026-12-05-generic-lead-guard.md. Founder go-ahead for the work is given (2026-12-05);
`migrate:prod` and `git push` still need his explicit "go" in the turn you ask (CLAUDE.md "Live warnings").
Read first: CLAUDE.md, docs/03 (#12 rhythm, #27), that handoff, `20261204020000_module_roles_grantee_member.sql` (the
current guard body — copy it verbatim and add only the new rule), journal 2026-12-04.

Fix: in `module_roles_guard_hierarchy` step (3) (the NON-org-admin branch; steps 1, 1b, 2 unchanged), refuse INSERT and
UPDATE whose `new.role` is one of `director`, `coordinator`, `lead`, `position`. Org admins, superadmins and the service
path (seed, `pending_invite_apply_held`) keep them. Place it AFTER the authority check (same no-oracle reasoning as the
active-member rule). Do NOT change `module_position_rank` (the rank map and every rank gate read it).
Check first: grep every non-admin writer of `module_roles` (the 20261204020000 header lists them) and every test that has a
NON-admin grant a generic word — `packages/db/src/fable-mediums.test.ts` uses `coordinator` for synagogue staff, but
granted by the OWNER connection (bypass), which must keep working; it then grants `maker`, which must also keep working.
Decide and record whether a non-admin may still DELETE a generic-word row (recommended: yes, cleanup stays possible).

Tests: add to `fable-mediums.test.ts` — for all six modules a non-org-admin staff member granting each generic word ->
refused with the new message; control: the same caller granting the module's real lower role succeeds; an org admin
granting `lead` still succeeds; UPDATE of an existing role to `lead` by staff -> refused. Prod verifier: extend
`scripts/prod-verify-fable-mediums.mts` (or copy it) with a rolled-back probe (vm admin -> `lead` refused, -> moderator
granted) and a body check; run it BEFORE and AFTER. Regenerate nothing in docs/rank-admission-map.md unless its test says
so (the rank function is unchanged).

Rhythm: claim a migration version with other sessions first (`ListAgents` -> `SendMessage`); draft -> 2–3 narrow
adversarial reviewers on the draft -> CI's exact order locally (one fresh reset+seed, db suite then e2e; check memory
before starting Docker, CLAUDE.md) -> fresh reviewers on the finished work -> `pnpm backup:prod` -> dry run (must list
only your file) -> ask for "go" -> apply -> verifier after -> docs (fable-review §8 LOW marked closed with date, journal,
CLAUDE.md one-liner) -> commit with `git commit -- <paths>` -> push only your own commits (rebuild on origin/master,
recipe in journal 2026-11-26) on his "push". Done = migration + tests + before/after verifier + docs + a table of every
finding's disposition.
