-- ===========================================================================
-- STAFF "View as" follow-up: the picker shows the person's REAL list during a
-- superadmin view (founder 2026-11-30, choice "A"; docs/13 "STAFF VIEW AS").
-- ===========================================================================
--
-- The founder, viewing Alice's whole account as superadmin, opened Classroom
-- -> View as and saw "There is no one ... whose screen you can view", while
-- Alice herself sees Charlie, Dana and Gabe. view_as_staff_targets returned
-- nothing under ANY view (`not in_view_as()`), meant to stop a viewed screen
-- from starting a view of its own. That protection is already total elsewhere:
-- the proxy refuses every non-GET request while a view is open (the start is a
-- form POST), and view_as_staff_start itself refuses inside a view. So the
-- empty list protected nothing and broke the "same screen" rule.
--
-- Now: an ordinary request, or a LIVE superadmin (platform) view of the
-- person, gets the person's real list. A staff view, or a dead/forged view
-- token, still gets nothing (fail closed). The body is otherwise identical to
-- 20261127010000's. The buttons on the list do nothing during a view (the
-- read-only notice), like every other button.
--
-- view_as_platform_ok() never raises (docs/12) and is granted to authenticated.

create or replace function public.view_as_staff_targets(p_org uuid, p_module text)
returns table (user_id uuid, display_name text, roles text[])
language sql
stable
security definer
set search_path = ''
as $$
  select m.user_id,
         p.display_name,
         -- Only the person's seats IN the caller's area (review: a scoped professor
         -- must not learn of a GA seat in another class).
         (select pg_catalog.array_agg(distinct g.role order by g.role)
          from public.module_roles g
          join public.view_as_staff_area(p_org, auth.uid(), m.user_id) a
            on a.module_key = g.module_key and a.person_scope is not distinct from g.scope_ref
          where g.org_id = p_org and g.user_id = m.user_id and g.module_key = p_module)
  from public.org_members m
  left join public.profiles p on p.user_id = m.user_id
  where auth.uid() is not null
    -- A view shows the person's real list (founder 2026-11-30, "A"): an ordinary request, or a
    -- LIVE superadmin (platform) view of the person. Never under a staff view or a dead/forged one.
    and (not public.in_view_as() or public.view_as_platform_ok())
    and m.org_id = p_org
    and m.user_id <> auth.uid()
    and coalesce(m.status, 'active') = 'active'
    and m.role not in ('owner', 'admin')
    and exists (select 1 from public.org_members me
                where me.org_id = p_org and me.user_id = auth.uid()
                  and coalesce(me.status, 'active') = 'active')
    and not exists (select 1 from public.user_private u where u.user_id = m.user_id and u.is_superadmin)
    and exists (select 1 from auth.users u
                where u.id = m.user_id and u.deleted_at is null
                  and (u.banned_until is null or u.banned_until <= pg_catalog.now()))
    and not public.account_has_left(m.user_id)
    and exists (select 1 from public.view_as_staff_area(p_org, auth.uid(), m.user_id) a
                where a.module_key = p_module)
  order by p.display_name nulls last;
$$;

revoke all on function public.view_as_staff_targets(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.view_as_staff_targets(uuid, text) to authenticated;

-- (grants restated above, exactly as 20261127010000: authenticated only.)
