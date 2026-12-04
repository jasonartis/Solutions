-- 20261204010000_activity_rollup_cap.sql
--
-- CLOSES the Fable MEDIUM "activity_rollup amplification"
-- (docs/history/fable-review-2026-11-12.md §6; handoff
-- docs/history/handoff-2026-12-04-fable-mediums.md, Fix A).
--
-- THE GAP. `activity_events.action` is free text (shape CHECK only, founder
-- decision 1, 2026-08-10: no vocabulary table, so adding an action never needs a
-- migration). `activity_rollup` is keyed on (user, org, module, action) and is
-- never pruned. `authenticated` may INSERT into `activity_events` through
-- PostgREST, which accepts bulk arrays — so one active member could mint
-- thousands of PERMANENT rollup rows in one request (reproduced: 27 -> 527 rows
-- from one 500-row INSERT). Own org only; no tenancy crossing (the guard forces
-- user_id and active membership), so the harm is bloat of a superadmin-only
-- table and noise in /console/engagement.
--
-- THE CLOSE. Bounded cardinality per person, still with no vocabulary table: a
-- row whose `action` is NOT already in the person's rollup for that
-- (org, module) is refused once that rollup already holds 64 distinct actions.
-- An action they already have is always accepted, at any count. The largest real
-- vocabulary is 13 (packages/platform/src/activity.ts call sites), so 64 leaves
-- ~5x headroom for vocabulary growth without a migration.
--
-- WHY THE CHECK IS IN `activity_rollup_apply` (AFTER ROW), NOT IN
-- `activity_event_guard` (BEFORE ROW) AS THE HANDOFF SUGGESTED. Postgres queues
-- AFTER ROW triggers and fires them at the END of the statement. In a 500-row
-- bulk INSERT every BEFORE-row invocation therefore runs before ANY rollup row
-- of that statement has been written, so a cap that counts the rollup in the
-- BEFORE trigger sees the pre-statement count (e.g. 27) for all 500 rows and
-- lets every one through — the exact attack shape. The AFTER-row invocations run
-- one after another, each seeing the rollup rows the previous ones wrote, so the
-- 65th distinct action in the statement raises and the WHOLE statement (events
-- and tallies alike) rolls back. Same atomicity argument as the maintainer's
-- original header: this trigger may raise because `recordActivity` treats the
-- activity INSERT as failable and swallows it (founder decision 3).
--
-- CONCURRENCY. Two transactions could each count 63 and each add a new action.
-- On the NEW-action path only (rare: the first time a person does a given thing
-- in a given org/module) the function takes a transaction-scoped advisory lock
-- on (user, org, module) and re-counts after it, under READ COMMITTED's fresh
-- per-statement snapshot. The common path (an action already in the rollup)
-- takes no extra lock. `lock_timeout = 1s` bounds the advisory wait too.
--
-- WHAT IS NOT CHANGED: the guard, the CHECKs, the policies, the pruner, account
-- deletion's rollup cleanup. Existing rollups above 64 (none expected; prod is
-- measured by scripts/prod-verify-activity-events.mts) keep working for actions
-- they already hold and simply cannot gain new ones.
--
-- Applies to an EMPTY database (CI): replaces a function only.

create or replace function public.activity_rollup_apply()
returns trigger
language plpgsql
security definer
set search_path = public
set lock_timeout = '1s'
as $$
declare
  v_distinct integer;
begin
  -- THE CARDINALITY CAP (20261204010000). Only a NEW action for this
  -- (user, org, module) is ever counted against the cap.
  if not exists (select 1 from public.activity_rollup r
                 where r.user_id = new.user_id and r.org_id = new.org_id
                   and r.module_key = new.module_key and r.action = new.action) then
    -- Serialise new-action inserts for this (user, org, module) so two
    -- concurrent transactions cannot both pass at 63.
    perform pg_advisory_xact_lock(
      hashtextextended('activity_rollup_cap:' || new.user_id::text || ':' || new.org_id::text || ':' || new.module_key, 0));

    -- Re-check after the lock (fresh snapshot per statement): another
    -- transaction may have added this very action, which is then not new.
    if not exists (select 1 from public.activity_rollup r
                   where r.user_id = new.user_id and r.org_id = new.org_id
                     and r.module_key = new.module_key and r.action = new.action) then
      select count(*) into v_distinct
        from public.activity_rollup r
       where r.user_id = new.user_id and r.org_id = new.org_id and r.module_key = new.module_key;
      if v_distinct >= 64 then
        raise exception 'activity: too many distinct actions for this person in this org and module';
      end if;
    end if;
  end if;

  -- Unchanged from 20260810010000 below this line.
  insert into public.activity_rollup as r (
    user_id, org_id, module_key, action,
    first_observed_at, last_activity_at, observed_actions, observed_since
  )
  values (
    new.user_id, new.org_id, new.module_key, new.action,
    new.occurred_at, new.occurred_at, 1, new.occurred_at
  )
  on conflict (user_id, org_id, module_key, action) do update
    set first_observed_at = least(r.first_observed_at, excluded.first_observed_at),
        -- `greatest`, not `excluded`, so the column is MONOTONIC (see
        -- 20260810010000 for the reasoning).
        last_activity_at  = greatest(r.last_activity_at, excluded.last_activity_at),
        observed_actions  = r.observed_actions + 1;

  return null; -- AFTER trigger: the return value is ignored.
end;
$$;

-- Trigger functions hold no api-role EXECUTE (docs/03 #17, #27). `create or
-- replace` keeps the existing ACL; restated so this file stands on its own.
revoke execute on function public.activity_rollup_apply() from public, anon, authenticated, service_role;
