# Build Plan

Strategy (docs/00 principle 1): build real modules first, extract the platform from what they share. Order decided 2026-07-06.

> **THIS FILE IS STALE BEYOND 2026-07-16 — read the "Where we actually are" section at the
> bottom first.** M0–M6 below all shipped, but the plan was never extended past them, so it
> describes none of the six weeks of work that followed (the shared user model and its slices,
> view-as, the per-person data browser, engagement monitoring phases 1–3, the Owner Console
> tooling). The de-facto roadmap since then has been CLAUDE.md's "Next / open" list. Recorded
> 2026-08-29 rather than silently left, because a plan that stops without saying so reads as a
> plan that was completed.

## M0 — Foundation skeleton (deliberately thin)

Repo scaffold (pnpm+Turborepo monorepo, TypeScript, lint/format), Supabase local + cloud project, Drizzle + first migration, auth (login/signup/magic link), core tables (orgs, org_members, org_modules, module_roles), app shell (nav shows enabled modules), platform-owner console (create org, toggle entitlements), seed script, CI (typecheck/test/migrate/deploy), Vercel deployment, Sentry + UptimeRobot.

Includes the **dev-script harness** (docs/01 dev-mode matrix): named start/stop commands for native/Docker/cloud-staging combinations, layered env loading with committed templates, strict env validation (`${VAR:?msg}` in compose), masked resolved-config echo, cloud-mode guard rails, `--dry-run`. Patterns from the prior-art review (docs/06) — building them into M0 is cheap; retrofitting isn't.

**Acceptance:** founder logs into prod; creates test org; enables a stub module; a second user in another org can't see any of it (RLS verified by test); a PR runs green CI and auto-deploys; every dev-mode command in the matrix starts and stops cleanly on the founder's Windows machine.

**Explicitly excluded:** dashboard builders, ingestion frameworks, any primitive no module needs yet.

**Status: DONE (2026-07-07).** Live in production at solutions-platform.vercel.app (Vercel + GitHub Actions, prod Supabase migrated); RLS isolation proven by test; CI green with e2e. ~~Sentry/UptimeRobot are not yet wired (tracked as a founder action, docs/12).~~ **CORRECTED 2026-09-23 (staleness audit): both are wired and live** — UptimeRobot since 2026-08-31, Sentry since 2026-09-06 (docs/18 item 1). This line was never updated when they shipped.

## M1 — Module 3: Synagogue Schedules (first real module)

Why first: smallest scope, live demand (replaces founder's current Sheets solution), and it forces org multi-tenancy, public pages, the API connector + cache (myzmanim, hebcal), the settings primitive, the worker + render pipeline, and i18n/RTL.

**Acceptance:** one real synagogue configured end-to-end; a maker generates a week's schedules; "Export" produces all enabled presets correctly; the public page serves congregants with no login; results match the founder's existing Sheets output for the same week.

**Status: ACCEPTANCE PASSED (2026-07-07 night).** Pozna's real Shabbos schedule reproduced from real myzmanim values (49 module tests). Full rule grammar exposed in the maker UI; production configured for the real org `pozne`. Remaining: myzmanim live auth is parked (context in the module spec) since the export pipeline (worker) already renders correctly; prod exports run via `pnpm worker:prod` on the founder's PC pending the VPS (docs/10).

## M2 — Module 2: Classroom (second real module)

Why second: the founder's most mature existing solution, and it forces files/storage, workflow state machines, visibility windows + retention, approval-adjacent flows, the gradebook, code rendering with line comments, the Google connector (roster sync, Drive video embeds), notifications, and surveys.

**Acceptance:** a full simulated course cycle in staging with seeded students: publish materials on a schedule → students submit multi-file homework → GA grades by subproblem → peer review round-trips with the assignment matrix → gradebook computes `0.2*peer+0.8*GA`-style combination → student sees only Final when flipped visible → retention sweep hides submissions.

**Status (2026-07-09, later): core spec surface COMPLETE.** Beyond the 2026-07-09-morning core loop, subsequent slices shipped: exam grading (problem structure, per-subproblem scoring, published finals), per-class surveys with aggregate reveal, **automatic weighted gradebook combination** (GA+peer blend, renormalized, override-wins), and the retention sweep (daily worker job purging/hiding expired materials/publications per settings). Submission retention's founder decisions (never delete; hide from students+GAs after a per-class date; professor manual re-reveal) were also **implemented** the same window (`20260709080000_classroom_submission_retention.sql` — `cls_classes.submissions_hidden_from`, `cls_submissions.visible_override_until`, both wired to UI) — the module spec doc had gone stale claiming this was still an open item; corrected 2026-07-12. **Correction (2026-09-03, found by the 2026-08-29 survey below): this file previously said
"Module 2 has no known remaining gaps against its own spec" — the module's own spec
(docs/modules/module-2-classroom.md's "Professor role scoping" section) lists that item as
`still OPEN, don't build` (2026-07-16, needs a founder decision + real RLS work, Opus tier).
The claim above was wrong; the spec is the source of truth. GA-specific dedicated views (vs.
the shared grading console) remain a separate nice-to-have, not required.

## Extraction pass (after M2)

The platform-defining milestone: factor everything modules 2 and 3 share into `packages/platform`, refactor both modules onto the shared primitives, write/finalize docs/03 conventions against reality, designate `modules/synagogue-schedules` the canonical exemplar, and update CLAUDE.md. **Acceptance:** both modules pass their e2e suites on shared primitives; a written checklist proves a new module needs no code outside its own folder + platform extensions.

**Status: DONE (2026-07-07), extended twice more (2026-07-09).** `is_org_admin()` + `DERIVED_SCOPE_PLACEHOLDER` + the new-module acceptance checklist landed in the first pass; a second pass added `module_can_manage()` (export-controls dispatcher) and further conventions (docs/03) as real modules kept proving them out. `modules/sample` (module 0) is the living template, annotated convention-by-convention, with its own seed + e2e.

## M3 — Module 1: Make-a-Match

First module built "the fast way" against stable conventions — this validates the whole model. Forces: question engine, pair scoring with the stale-row worker pattern, approval queues, conversations, dealbreaker/lock settings. **Acceptance:** built in days-not-weeks (if not, fix the conventions, that's the real deliverable); full flow singles→questions→scores→mutual agreement→introduction works with seeded data.

**Status (2026-07-10): usable end-to-end.** Full UI shipped on the live schema — single view (answer questions, see top-X matches, share-with-match reveal via the `mm_shared_answers` definer fn), matchmaker view, admin console (approval queue, question authoring, recompute). The `matchmaking.rescore` worker job now runs the same pure engine on a 30s tick, so recompute is automatic (the manual button is now just an instant-refresh convenience). Validated the "days-not-weeks" acceptance goal for the conventions. Group/assignment management UI shipped 2026-07-11. **Mutual-agreement→introduction shipped 2026-07-16** (`mm_interests` + `mm_mutual_matches()`/`mm_mutual_pairs()` definer fns, express/withdraw UI, "It's a match!" reveal, matchmaker/admin facilitation views — see the module spec for the open reveal-email-vs-matchmaker-only question). **Remaining:** only the conversations primitive for users→admin messaging (still doesn't exist platform-wide).

## M4 — Module 5: Nail Salon

Forces: scheduling/availability, appointment state machine, billing/receipts, ledger/expenses, day-view live board. Reuses: roles ladder, settings+locks, workflows, notifications.

**Status (2026-07-10): usable end-to-end.** Operational spine (day board, booking, billing with auto earnings-ledger feed), worker chair view, manager back office (revenue summary, service catalog, promotions, expense log, shopping-list→expense flow), and **customer self-booking** (book + cancel) all shipped. Reporting expanded 2026-07-11 (net profit, top services, expenses by category). **Per-worker availability windows shipped 2026-07-16** (weekly schedule + time-off editor, enforced at every booking entry point — see module spec). **Remaining:** assignment-algorithm + reminder workers (the latter needs a notification primitive no module has yet).

## M5 — Module 4: Visual Messaging

Forces: canvas stack (Konva), vector layer storage, tree navigation, thumbnails, moderation (tombstones), PWA gestures. Deliberately after the platform is stable — its effort is frontend-deep, platform-shallow.

**Status (2026-07-11): the most feature-complete module on the platform.** Core loop (conversations, drawing, reactions), the gesture layer (swipe navigation, sibling dots, zoomed-out tree view), a full moderation queue (flag/review/tombstone/restore/freeze), and deep-link joining (open/invite policy, viewer seats for org members) all shipped — plus the **spec's entire layer-content vocabulary**: freehand strokes, emoji stamps, styled text, and image stamps, all mixable in one reply. All of it built with **zero migrations** beyond the original 2026-07-09 schema (the security review anticipated image stamps' storage needs a session ahead of the UI). Remaining **(updated 2026-09-04)**: ~~per-org tunable size/opacity guards~~ **DONE** (commit `1bb84f1`, no migration — `org_modules.settings` + `/o/[orgSlug]/settings`, with an e2e); org-per-group auto-creation for ad-hoc groups — **SHAPE SUPERSEDED 2026-09-06, corrected here 2026-09-15 — see [docs/20](20-public-square.md).** Per-pair orgs were REJECTED by the founder as a category error (*"Dana messaging her sister is not being done as members of an organization"*); the live shape is ONE shared org, and its security mechanism is still being worked (docs/20 §31). The 30-day invite expiry is now an ORPHANED decision (docs/20 §7.7). **The description that follows is history, not a plan:** (per-pair lightweight orgs, accept-first consent, 30-day invite expiry; the full design and the five pieces to build are in the module spec's "SHAPE DECIDED 2026-09-04" entry, and it is Opus-tier migration work); and anonymous public view-links (explicitly deferred as a future enhancement, not v1). A live cross-org hole found alongside is fixed (`20260904010000`) — and the same class exists in four OTHER modules, unfixed: [docs/19](19-seat-authority-audit.md).

## M6 — Module 6: Speed Dating

Last on purpose: leans on module 1's primitives (questions, matches, orgs) plus the two heaviest new pieces — Jitsi video (provider interface, VPS) and the Socket.IO orchestration engine. **Acceptance:** a seeded 7v7 test event runs end-to-end locally against docker-jitsi with simulated clients; organizer console controls a live event; mutual-interest reveal honors privacy rules.

**Status (2026-07-09): event-runnable minus video.** Full UI (events, registration, lifecycle controls) plus the **real rotation engine + automatic round-clock worker** (two-sided/single-pool rotation, byes, block avoidance, no-repeat enforcement — 7 unit tests, 7 live clock assertions) replaced the manual organizer stand-in. Mutual-interest reveal honors privacy end-to-end (proven by e2e). Notes/reports/blocks UI shipped 2026-07-11. **Lobby/live-round UI shipped 2026-07-16** (live "who you're paired with now" + countdown, computed from `ends_at` since the schema's `'break'` state is never actually written — see module spec for a real bug caught and fixed in the manual round-advance action along the way). **Two-sided capacity + waitlist shipped 2026-07-16** (also revealed pool sides were never actually used anywhere in the app until this pass; capacity/labels + side selection + roster/promotion UI + the capacity-count enforcement via the `sd_side_registered_count` definer RPC — the count had an RLS-invisible-read bug caught by e2e, fixed in an Opus session `20260716020000`, see module spec). Remaining **(updated 2026-09-04)**: ~~Jitsi video (needs the VPS decision)~~ **the
provider interface, JWT join-token issuance, and the click-to-join UI are all
SHIPPED and CI-verified** — what's left is proving the `lib-jitsi-meet`
connection sequence against a real server. **⚠ UPDATED 2026-10-02: this is no
longer a VPS.** The founder chose **JaaS** (8x8-hosted, free to 25 monthly
active users) over self-hosting, and its provider is built — so what remains is
an ACCOUNT plus one real two-browser call, not infrastructure to stand up. Do
NOT stand up `docker-jitsi-meet` to verify this: it speaks a different
transport (BOSH vs JaaS's XMPP websocket) and a different MUC host, so it would
prove a code path we do not ship. docs/02 "Video" has the priced comparison; ~~resume-review
profiles beyond the profile card~~ **DONE** (the card now shows live, while
paired, not only after the encounter — a true pre-round "up next" preview
remains unbuilt, a real structural gap in the rotation engine, not this
line's concern); contact-share population on reveal **DONE**, no migration.
Full detail + the two real bugs CI caught along the way: the module spec's
2026-09-04 entries.

## Cross-cutting, throughout

- Every milestone updates docs + CLAUDE.md (stale docs are bugs).
- Backups verified by actually restoring (docs/05) before any real client data exists.
- Google Sheets connector matured opportunistically (M2 roster sync first, general import later) — it's the client-migration on-ramp.

---

## Where we actually are (surveyed 2026-08-29)

Produced by a full read of CLAUDE.md, docs/00/01/03/12/15, every module spec and the journal,
in answer to the founder's question *"what would it take to complete the platform as it is
scoped now?"*. **The load-bearing claims below were re-verified by hand** (this file's last
date, the primitives catalog, the slice markers); the sizings are estimates and are labelled
as such.

**Status: all seven milestones above (M0 → M6) are delivered.** 6 real modules live in
production plus `modules/sample` as the template, 41 migrations applied, ~18 of the 22
primitives in docs/01's catalog extracted, 141 db + 51 e2e tests green in CI's exact order.
Roughly **85–90% complete against the platform's current scope**.

**Remaining, at the pace the journal actually shows (~2–3 sessions/week):**

| Bucket | Size |
|---|---|
| **Go-live: enough to take a first paying client** — see [docs/18](18-go-live-checklist.md) | **~5–8 sessions ≈ 2–3 weeks** |
| Unbuilt user-model slices (slice 4 defaults-on-join; entity-level joinPolicy) | 3–5 sessions |
| Module tails — largest single item is speed-dating's Jitsi video (needs a VPS); also the two **unbuilt primitives, Notifications and Conversations** (docs/01 lines 87–88) | 10–15 sessions |
| Deferred hardening (mostly optional) | 8–12 sessions |
| **Everything currently scoped** | **~25–40 sessions ≈ 10–16 weeks** |

**Excluded from those numbers, deliberately:** modules 7 (Redt-It) and 8 (Energy Analytics),
both marked DRAFT / NOT SCOPED — module 8 needs a file-level investigation of the legacy app
before it can even be estimated; any new client engagement; and the **generalization pass**
docs/00 warns about, which reselling an *existing* module to a *second* client would need and
which nobody has budgeted.

**The honest caveat about the total: there is no defined finish line.** The scope past M6 is a
living list, not a plan with a bottom — which is the real reason the range is wide, and is why
the go-live subset is the number worth planning against.

**Two external clocks:** Supabase removes the legacy auto-expose **2026-10-30** (when the
`ALTER DEFAULT PRIVILEGES` drift item stops being theoretical), and Vercel Hobby prohibits
commercial use the day a client pays (docs/18 item 5).

### Doc contradictions found by the same survey — **ALL FIXED 2026-09-03**

Recorded so the next reader does not trust the wrong one. None was urgent; all were cheap.

1. ~~This file said classroom "has no known remaining gaps against its own spec"~~ — **fixed**:
   this file's M2 status now says professor role scoping is `still OPEN, don't build`, matching
   the module-2 spec (the actual source of truth for that item).
2. ~~docs/15 §11 slice 2 (per-module ladders) carries no `[BUILT]` marker~~ — **fixed**: it now
   carries a `[PARTIAL — 3 of 6 modules rank-mapped]` marker, reconciling it with CLAUDE.md's
   "slice 4 is the only unbuilt slice left" (true only in the narrow "no OTHER slice is
   zero-progress" sense — slice 2 itself was genuinely partial, not finished).
3. ~~The privacy-policy line is called a precondition in both docs/12 item 6 and docs/17 §9~~ —
   **fixed**: docs/17 §9 now carries a correction pointing to docs/12 item 6 as the current,
   accurate state of that obligation (still owed, both phases) rather than repeating a
   precondition claim that had already been broken by the time phase 2 shipped.

## Open founder design questions (moved here from the private to-do file, 2026-11-17)

These lived only in `founder-todo.md`, which is git-ignored and which chats read only when asked, so
they could be lost. **This section is now their home**; CLAUDE.md's "Founder decisions pending"
points here. None is urgent and none blocks other work. **Do not start any of them unprompted.**
When the founder picks one up, open a fresh chat for it, ask it as a concrete scenario (CLAUDE.md
"Founder profile"), record the answer in the relevant module spec or doc, and strike the row here.

| # | Question | Where it stands (2026-11-17) | Where the answer goes |
|---|---|---|---|
| 1 | **Module-role ladder:** may a module's senior role grant junior roles without being an org admin? (e.g. a classroom professor making a GA or student, a nail-salon manager appointing cashiers) Each module's ladder differs. | Partly happened: visual-messaging and matchmaking admins can grant (`20260925030000`; the Fable 2026-11-12 MEDIUM on that path is CLOSED 2026-12-04: they may only seat ACTIVE org members, `20261204020000`). No per-module decision for the rest. A professor can already enrol people into their own class. | each module spec; docs/19, docs/24 |
| 2 | **Role labels everywhere:** always show which role and where ("Org A Member", "Classroom Professor"), plus a switch when someone holds several roles. | First pass of clearer labels done ("Organization role" vs "Module role: X"). The full layout pass across every module is open. Detail: founder testing items 31–42 in `founder-feedback.md` (git-ignored; copy them here when this is picked up). | docs/22 or a new doc |
| 3 | **Cross-org module switching:** move between Org A and Org B from inside a module you belong to in both. | Open. (The rest of that proposal is settled: accept-required invites BUILT, docs/25; Public Square DECIDED 2026-11-15, docs/20 §32.9.1, not built.) | docs/20 |
| 4 | **Owner-only settings:** reserve some org actions for owners, with admins limited to people and modules? | Decided for now: admins keep full org powers. **Revisit only if a real client asks.** | docs/15 |
| 5 | **Rename the prod org "Solutions" to "Pozna Synagogue"?** (slug `pozne` stays; it is in the public link) | Asked long ago, never answered. A real prod data change, so it needs his yes. The Owner Console has a rename field. | journal |

| 6 | **CI browser tests that block deploys (added 2026-11-17):** on 2026-11-17 a costs-page-only commit needed FOUR CI attempts; each failed a different test by a 5 s wait after a click, and the automatic retry always failed because the first try had already changed the shared demo data. Options: **A** make the long tests (matchmaking, classroom grading, visual messaging) create their own data so a retry starts clean — the real fix, 1–2 Sonnet chats; **B** after a click that saves, wait for the server's reply instead of a fixed 5 s — small, keeps the strict rule; **C** a longer limit for a few heavy steps only — partly undoes the founder's 2026-08-04 "keep CI strict" decision; **D** turn the retry off (clearer first error, fixes nothing); **E** keep re-running. **Recommended: B, then A.** | Open — founder to decide when to schedule; no migration, Sonnet work. Evidence: journal 2026-11-17 "CI e2e NEEDED FOUR ATTEMPTS", run 44056991494. | `apps/web/playwright.config.ts` header; docs/03 test discipline |

| 7 | **Costs: actuals ledger + client receivables by hand (added 2026-11-20):** record what each vendor really billed against the forecast, and what each client owes/paid/is late on. One migration or two? Where does a client's agreed fee live? Do clients see their own invoices? **Also in that doc, small Sonnet tasks needing no migration: fold docs/28's standby costs into the model (A10), re-fetch the "assumption" prices, replace assumptions with measured numbers after a first client (A9).** | Ideas written, nothing built. Founder decided 2026-11-10: invoice by hand first, no card processing. Needs Opus (migration). Not urgent until a first client signs. | [docs/costs/ideas.md](costs/ideas.md) (A1, B, section C) |

| 8 | **Prod copy for development — BUILD IT (added 2026-11-24).** One script: a scrubbed, one-way copy of prod in a separate local stack so bugs and migrations can be tried on real data shapes. **Designed, spiked three times and adversarially reviewed; nothing built.** Founder decisions: one-way only (data never merges back, fixes return as migrations), 30-day auto-expiry of the saved scrubbed file, v1 = founder only / everything, **per-requester profiles and a second developer's setup are DEFERRED but must not be forgotten (docs/32 §7)**. Build needs Opus (scrub + restore are security-sensitive); one chat; paste-ready prompt in docs/32 §9. | Design done: [docs/32](32-prod-copy-for-development.md). Waiting for the founder to start the build. Open legal questions: docs/31 B4, D6. | docs/32; journal |
| 9 | **AUDIT DONE 2026-11-24 → [docs/history/console-drift-audit-2026-11-24.md](history/console-drift-audit-2026-11-24.md): most pages read live; declared-list ones are guarded by tests; what can still go stale and five small follow-ups are listed there. STATUS 2026-11-25: follow-ups 1 (label "person-linked only") and 2 (last-verified dates; vendors page already had last-edited) DONE in `6d51dbc`; 3 (triage the data browser's indirect-link report) + 4 (a test that every public table is classified) are TO DO as row 10 below; 5 (real view-as for more modules) is the View-as session's own work, not a separate task.** Original: Do superadmin tools and summaries follow live platform activity? Founder worry: a console page that rests on a declared list can drift from what clients see. Known: real view-as (classroom) runs the same pages with a no-drift e2e test; whole-account widening is designed (docs/13, another session). `/console/positions` reads live SQL. Not checked: every other console summary, the table view-as (`SectionTable`, declarations guarded by a coverage test) and the data browser. | An audit (read-only, Sonnet) that lists each console page and says "live from the database" or "declared list + the test that guards it". | docs/13; this table |

| 10 | **Console drift follow-ups 3 + 4 — TO DO (founder said "do your recommendations", 2026-11-25).** (3) Triage the data browser's tier-2 "indirect link" report: a table that reaches a person only through a child row is not shown when you look that person up; for each reported table decide person-link (add a `via` declaration) or not-person-data (record why). (4) Add a ratchet test that EVERY `public` table is classified somewhere (data browser, table view-as, or an explicit "no person data" list with a reason) so a new table cannot slip past every console tool. No migration. **Needs Opus** (it decides what counts as person data). One fresh chat; paste-ready prompt in [handoff-2026-11-25-console-drift-followups.md](history/handoff-2026-11-25-console-drift-followups.md). Follow-up 5 (real view-as for more modules) is NOT here: it is the whole-account View-as work (docs/13; migrations `20261125010000`/`20261126010000` claimed by session b0). | Not started; waiting for the founder to open the chat. | the data-browser declarations; docs/13; journal |

| 11 | **Should leaving an org remove your module roles? (added 2026-12-04, found by the review of the Fable-MEDIUM fix)** Scenario: charlie (vm admin) makes bob a `moderator` while bob is a member. Bob is removed from the org. His `module_roles` row stays (nothing deletes it; it is dormant because every role check also needs active membership). Months later an org admin re-invites bob and he accepts: bob is a moderator again at once, even if charlie lost his own vm admin since, and neither the inviting admin nor bob is shown that. **A** — leaving/removal deletes that person's module roles in that org (an `org_members` AFTER DELETE trigger; a re-invited person starts with no roles, like a stranger; the invite can carry a role as today). **B** — keep them, but show "will come back as: moderator" on the invite and the accept screen. **C** — leave as is. **Recommended: A** (matches what a "remove" means elsewhere; pre-invites still carry a role). Severity LOW: only an org admin can re-admit the person. Pre-existing, NOT caused by `20261204020000`. | **DECIDED 2026-12-04: A** ("go with your recommendation"). BUILT and ON PROD the same day: `20261204030000_org_leave_drops_module_roles` (verified, journal 2026-12-04). | journal 2026-12-04; fable-review-2026-11-12 |

Settled the same day and NOT here: the matchmaking "It's a match!" panel (module-1 spec 2026-11-17).
