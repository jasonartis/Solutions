# Handoff 2026-12-04 — close the two Fable MEDIUMs (fresh chat, **Opus**)

Why Opus: both fixes change triggers/guards in `supabase/migrations/` (CLAUDE.md "Model choice"). Fable not needed: same
shape as already-audited patterns. Source of the findings: [fable-review-2026-11-12.md](fable-review-2026-11-12.md) §6 and §8.

## Paste-ready prompt

You are Opus. Task: close the two reproduced MEDIUM findings in docs/history/fable-review-2026-11-12.md (§6
`activity_rollup` amplification, §8 `module_roles` grantee not required to be an org member). Founder go-ahead for the
work is given (2026-12-04); `migrate:prod` and `git push` still need his explicit "go" in the turn you ask.
Read first: CLAUDE.md, docs/03 (#12 rhythm, #27), docs/12, docs/25 §11.3 + §12, that review file.
Before writing a migration: `ListAgents` and claim two version numbers with other sessions; another session has an
UNCOMMITTED `20261130010000_view_as_targets_in_view.sql` in the tree. `migrate:prod` applies every pending file, so move
foreign files out for the dry run (CLAUDE.md "Live warnings"). `pnpm backup:prod` first.

**Fix A (activity):** in `activity_event_guard`, refuse an INSERT whose `action` is not already in the caller's rollup for
that (user, org, module) once that rollup holds >= 64 distinct actions (largest real vocabulary is 13). No vocabulary
table (founder decision 1). Tests: an N+1 probe in `rls.test.ts`; add a REAL probe to
`scripts/prod-verify-activity-events.mts` (its current check only asserts the regex exists, so it passes vacuously) —
with a control that a normal member still records the normal actions.

**Fix B (module_roles):** add one conjunct to `module_roles_guard_hierarchy` step (3): the grantee must be an ACTIVE
`org_members` row of `new.org_id`, else raise. Check first whether `seed.ts` order or any definer needs a bypass.
RLS test naming it for all six modules; probe in `scripts/prod-verify-module-roles-census.mts`.

**HARD REQUIREMENT (founder, 2026-12-04): pre-invites must keep working exactly as they do everywhere else.**
The founder asked for this explicitly: an org admin may attach a module role to an org invitation for an address with no
account or not yet in the org, and the role is granted at ACCEPT (docs/25 §11.3 item 1, §12). Fix B must close only the
RAW door (a module admin writing a `module_roles` row for a non-member), never the invite door. Before shipping, prove:
1. Read the accept path (`org_accept_invite` / the pending-invite claim that applies `module_role` rows) and say in
   writing whether it inserts the role AFTER the membership is active, and as which role (definer vs caller). If the
   order is wrong, fix THE ORDER, not the guard.
2. Add regression tests (db + the existing e2e `pending invites…` specs must stay green): (a) address with NO account,
   org invite + module role -> sign up -> accept -> role granted; (b) existing non-member account, same -> granted at
   accept; (c) the chat pre-invite held until org member + vm role, then created; (d) the inviter losing authority
   before accept -> role NOT granted (existing behaviour); (e) the raw insert for a non-member by a non-org-admin
   module admin -> refused, with a control that the same insert for an active member succeeds.
3. Grep every other writer of `module_roles` (migrations, definers, `seed.ts`, scripts, e2e fixtures) for non-member
   grantees; list them in the migration header with their disposition.
4. Run CI's exact order locally (db suite then e2e, one fresh reset+seed) before calling it green.
Do NOT re-decide the open LOW (generic `lead` rank-2 fallback): record it, leave it.

Done = both migrations + tests + prod verifiers (before/after evidence) + docs (fable-review file marked closed with
date, journal entry, CLAUDE.md one-liner) + a table of every finding's disposition. Ask the founder for "go" with the
dry-run list and unpushed commits in hand.
