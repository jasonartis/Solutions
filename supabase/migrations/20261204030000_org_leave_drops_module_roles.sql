-- 20261204030000_org_leave_drops_module_roles.sql
--
-- LEAVING AN ORG REMOVES YOUR MODULE ROLES IN IT (founder decision 2026-12-04,
-- option A of docs/04 open question #11, found by the adversarial review of
-- 20261204020000).
--
-- THE GAP (pre-existing, LOW). Nothing deleted `module_roles` when an
-- `org_members` row went. A role given while someone was a member stayed behind,
-- dormant (every role check also needs active membership), and came back LIVE
-- the moment an org admin re-invited the person and they accepted — even if
-- whoever granted it had since lost their own authority, and with neither the
-- inviting admin nor the person shown that. The same "dormant, then live on
-- accept" class as Fable §8, reached through history instead of a fresh INSERT.
--
-- THE CLOSE. An AFTER DELETE trigger on `org_members` deletes that person's
-- `module_roles` in that org. Every way out goes through a DELETE of the seat:
-- an admin removing someone, the person leaving or declining
-- (apps/web/lib/org-members.ts removeOrgMember), account deletion/silhouette
-- (which already deleted module_roles first) and org deletion (cascade).
-- A re-invited person starts with no module roles, like a stranger; an org
-- invite can still carry a role, granted at accept (docs/25 §12, unchanged).
--
-- WHY IT CLEARS THE CALLER'S IDENTITY. The deletes fire
-- `module_roles_guard_hierarchy` and `module_roles_guard_last_director`. When a
-- person LEAVES by themselves, auth.uid() is the leaver, who is not an org admin,
-- so step (3) would refuse "You cannot remove your own module seat" and the
-- whole leave would fail. Clearing `request.jwt.claims`/`.claim.sub` for the
-- delete makes both guards take their service path — exactly the pattern
-- `pending_invite_apply_held` uses (20261018020000:523-545), restored on every
-- exit. This is safe because the trigger decides nothing the caller chose: it
-- only removes rows of a seat that is already gone, in that seat's own org.
--
-- EXISTING DORMANT ROWS: deleted once below. Measured on prod 2026-12-04: 0 of
-- 32 rows have no seat, so this deletes nothing there; it exists so every
-- environment starts from the same rule.
--
-- Applies to an EMPTY database (CI): a function, a trigger, a no-op delete.

create or replace function public.org_members_drop_module_roles()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  old_claims text := current_setting('request.jwt.claims', true);
  old_sub    text := current_setting('request.jwt.claim.sub', true);
begin
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  begin
    delete from public.module_roles
     where org_id = old.org_id and user_id = old.user_id;
  exception when others then
    perform set_config('request.jwt.claims', coalesce(old_claims, ''), true);
    perform set_config('request.jwt.claim.sub', coalesce(old_sub, ''), true);
    raise;
  end;
  perform set_config('request.jwt.claims', coalesce(old_claims, ''), true);
  perform set_config('request.jwt.claim.sub', coalesce(old_sub, ''), true);
  return null; -- AFTER trigger: the return value is ignored.
end;
$$;

-- Trigger functions hold no api-role EXECUTE (docs/03 #17, #27).
revoke execute on function public.org_members_drop_module_roles() from public, anon, authenticated, service_role;

create trigger org_members_drop_module_roles
  after delete on public.org_members
  for each row execute function public.org_members_drop_module_roles();

-- One-off: remove grants that already have no seat (prod: 0 rows, 2026-12-04).
delete from public.module_roles r
 where not exists (select 1 from public.org_members m
                   where m.org_id = r.org_id and m.user_id = r.user_id);
