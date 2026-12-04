-- 20261204020000_module_roles_grantee_member.sql
--
-- CLOSES the Fable MEDIUM "module_roles never required the grantee to be an org
-- member" (docs/history/fable-review-2026-11-12.md §8; handoff
-- docs/history/handoff-2026-12-04-fable-mediums.md, Fix B).
--
-- THE GAP. Nothing in `module_roles_guard_hierarchy` or any policy checked the
-- GRANTEE's membership. A module admin who is NOT an org admin (nail-salon admin
-- since the beginning; matchmaking / visual-messaging admins since
-- 20260925030000) could write a module_roles row for someone outside the org.
-- The row is dormant while that person is outside (`has_module_role` requires
-- `is_org_member`) and goes LIVE the moment they are invited and accept — the
-- class docs/25 §11.3 refused to allow on pre-invites. Reproduced: charlie
-- (plain member, vm admin) inserted (demo-a, visual-messaging, bob, moderator)
-- for bob, not a member of demo-a -> INSERT 0 1.
--
-- THE CLOSE. In step (3) of the guard — the NON-admin module-staff branch —
-- INSERT and UPDATE now also require the grantee to hold an ACTIVE
-- `org_members` row in `new.org_id`. Checked AFTER the authority check, so a
-- caller with no authority gets the authority refusal and learns nothing about
-- membership. DELETE is untouched: removing a dormant grant stays possible.
-- Steps (1), (1b) and (2) are unchanged: the service path (auth.uid() null),
-- superadmins and org owners/admins still bypass the rank rules, so the org's
-- escape hatch (appoint/reassign a Director) keeps working exactly as before.
--
-- PRE-INVITES ARE UNAFFECTED (founder hard requirement, 2026-12-04). The only
-- path that grants a module role carried by an org invitation is
-- `pending_invite_apply_held` (20261018020000:402). Read 2026-12-04:
--   * it refuses to write ('held') until the invitee's org_members row is
--     status = 'active' (:510-513) and the module is enabled (:514-518), so the
--     role is inserted AFTER membership is active;
--   * it writes with the caller's identity CLEARED (:527-528), so this guard
--     takes the step-(2) service bypass and step (3) never runs for it;
--   * inviter authority (active org owner/admin, or superadmin) is re-checked
--     at apply (:458-492), so "inviter lost authority -> no grant" is unchanged.
--   The chat pre-invite (vm_conversation kind) writes vm_conversation_members,
--   not module_roles, and is gated on vm_user_is_module_member (:519).
--
-- EVERY OTHER WRITER OF module_roles, and its disposition:
--   * pending_invite_apply_held (above) ............ service bypass; unaffected.
--   * 20260724010000 §5 data migration ............. already applied, ran as the
--     migration role (bypass); grantees were class members. Not re-run.
--   * packages/db/src/seed.ts (service-role client) . bypass; unaffected.
--   * apps/web members/actions.ts addMember (superadmin "active immediately"),
--     addModuleRole; console/actions.ts ........... requireOrgAdminBySlug /
--     superadmin -> step-(2) bypass; unaffected.
--   * modules/classroom/ui/manage/actions.ts enrollClassMember (may run as a
--     NON-admin professor/coordinator -> step 3) .... grantee resolved by
--     `find_module_peer`, which returns ACTIVE org members only; passes.
--   * apps/web/e2e/platform.spec.ts:3165 ........... raw owner connection
--     (auth.uid() null) -> bypass; unaffected.
--   * packages/db/src/*.test.ts ..................... run under the suite; any
--     non-admin insert for a non-member there is a test of THIS gap.
--
-- NOT CHANGED (recorded, deliberately left): the LOW in the same review — a
-- rank-3 vm/mm admin can mint the generic word `lead` via the fallback ladder.
--
-- Applies to an EMPTY database (CI): replaces a function only; the trigger
-- `module_roles_guard_hierarchy` (20260720010000) keeps pointing at it.

create or replace function public.module_roles_guard_hierarchy()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  node_org uuid;
  node_module text;
begin
  -- (1) UNCONDITIONAL scope-node tenancy validation. Unchanged from
  --     20260720010000 (see that file for the reasoning).
  if tg_op in ('INSERT', 'UPDATE') and new.scope_ref is not null then
    select org_id, module_key into node_org, node_module
      from public.module_scope_nodes where id = new.scope_ref;
    if node_org is null then
      raise exception 'module_roles: scope node % does not exist', new.scope_ref;
    end if;
    if node_org <> new.org_id or node_module <> new.module_key then
      raise exception 'module_roles: scope node belongs to a different org/module (tenancy violation)';
    end if;
  end if;

  -- (1b) UNCONDITIONAL structural pin. Unchanged.
  if tg_op = 'UPDATE' and (new.org_id <> old.org_id or new.module_key <> old.module_key) then
    raise exception 'A module grant cannot be reassigned to a different org or module';
  end if;

  -- (2) Bypass the RANK rules for parties above every module ladder: the
  --     service role (auth.uid() null — seed/worker/pending_invite_apply_held),
  --     a superadmin, and an org owner/admin. Unchanged.
  if auth.uid() is null
     or public.is_superadmin()
     or public.is_org_admin(case when tg_op = 'INSERT' then new.org_id else old.org_id end) then
    return case when tg_op = 'DELETE' then old else new end;
  end if;

  -- (3) Non-admin module staff: the two-branch ladder rule, plus (20261204020000)
  --     the grantee must be an ACTIVE member of the org on INSERT and UPDATE.
  if tg_op = 'INSERT' then
    if new.user_id = auth.uid() then
      raise exception 'You cannot grant a module position to yourself';
    end if;
    if not public.module_caller_can_manage_seat(new.org_id, new.module_key, new.role, new.scope_ref) then
      raise exception 'You do not have authority to grant this position at this scope';
    end if;
    if not exists (select 1 from public.org_members m
                   where m.org_id = new.org_id and m.user_id = new.user_id and m.status = 'active') then
      raise exception 'A module position can only be given to an active member of this organization';
    end if;
    return new;

  elsif tg_op = 'UPDATE' then
    if old.user_id = auth.uid() or new.user_id = auth.uid() then
      raise exception 'You cannot change your own module seat';
    end if;
    if new.user_id <> old.user_id then
      raise exception 'A module grant cannot be reassigned to a different user';
    end if;
    if not public.module_caller_can_manage_seat(old.org_id, old.module_key, old.role, old.scope_ref) then
      raise exception 'You do not have authority over this seat as it currently stands';
    end if;
    if not public.module_caller_can_manage_seat(new.org_id, new.module_key, new.role, new.scope_ref) then
      raise exception 'You do not have authority to move this seat to that position/scope';
    end if;
    if not exists (select 1 from public.org_members m
                   where m.org_id = new.org_id and m.user_id = new.user_id and m.status = 'active') then
      raise exception 'A module position can only be given to an active member of this organization';
    end if;
    return new;

  else -- DELETE (unchanged: a dormant grant can still be removed)
    if old.user_id = auth.uid() then
      raise exception 'You cannot remove your own module seat';
    end if;
    if not public.module_caller_can_manage_seat(old.org_id, old.module_key, old.role, old.scope_ref) then
      raise exception 'You do not have authority to remove this position at this scope';
    end if;
    return old;
  end if;
end;
$$;

-- Trigger function: no api-role EXECUTE (docs/03 #17, #27). Restated.
revoke execute on function public.module_roles_guard_hierarchy() from public, anon, authenticated, service_role;
