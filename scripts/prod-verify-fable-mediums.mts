// PROD verification for the two Fable MEDIUM closes (2026-12-04):
//   20261204010000_activity_rollup_cap.sql        (Fix A)
//   20261204020000_module_roles_grantee_member.sql (Fix B)
//   20261204030000_org_leave_drops_module_roles.sql (option A, founder 2026-12-04)
// Findings: docs/history/fable-review-2026-11-12.md §6 and §8.
//
//   pnpm exec tsx scripts/prod-verify-fable-mediums.mts
//   pnpm exec tsx scripts/prod-verify-fable-mediums.mts --local
//
// No app credentials: the session pooler with SUPABASE_DB_PASSWORD from
// .env.deploy (same as prod-verify-module-roles-census.mts). Catalog reads plus
// BEHAVIOUR PROBES that run as a real member (`set local role authenticated` +
// request.jwt.claims) inside ONE transaction that is ALWAYS rolled back — nothing
// it writes survives, and no one signs in (no login_events; grace is excluded).
//
// RUN IT BEFORE *AND* AFTER `migrate:prod`. Pre-apply, [2]'s and [3]'s
// "refused" probes and [1]'s new-body markers FAIL while every CONTROL passes;
// post-apply everything passes. The before/after is the evidence.
//
// Why a new script: `prod-verify-migration.ts` checks function bodies only and
// would not exercise either refusal; `prod-verify-activity-events.mts`'s old
// amplification check only asserts the CHECK regex exists (passes vacuously).
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const local = process.argv.includes('--local')

const sql = local
  ? postgres(process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres', { max: 1 })
  : (() => {
      const env = readFileSync(resolve(root, '.env.deploy'), 'utf8')
      const get = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(env)?.[1]?.trim() ?? ''
      const ref = get('SUPABASE_PROJECT_REF')
      const pw = get('SUPABASE_DB_PASSWORD')
      if (!ref || !pw) throw new Error('Missing SUPABASE_PROJECT_REF / SUPABASE_DB_PASSWORD in .env.deploy')
      return postgres(
        `postgresql://postgres.${ref}:${encodeURIComponent(pw)}@aws-1-us-west-2.pooler.supabase.com:5432/postgres`,
        { ssl: 'require', max: 1 },
      )
    })()

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.log(`  FAIL  ${name} ${detail}`) }
}

class Rollback extends Error {}

try {
  console.log(`\nProd verification — Fable MEDIUM closes (20261204010000, 20261204020000, 20261204030000)`)
  console.log(`Target: ${local ? 'LOCAL' : 'PRODUCTION'}\n`)

  // -------------------------------------------------------------------------
  console.log('[1] Catalog: both functions, their settings, the new rules, the triggers, the ACL')
  const all = await sql<{ n: number }[]>`select count(*)::int as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public'`
  check('CONTROL: pg_proc lists public functions at all', all[0]!.n > 100, `${all[0]!.n}`)

  const fns = await sql<{ proname: string; secdef: boolean; config: string[] | null; body: string }[]>`
    select p.proname, p.prosecdef as secdef, p.proconfig as config, p.prosrc as body
    from pg_proc p join pg_namespace s on s.oid = p.pronamespace
    where s.nspname = 'public' and p.proname in ('activity_rollup_apply', 'module_roles_guard_hierarchy')`
  const fa = fns.find((f) => f.proname === 'activity_rollup_apply')
  const fb = fns.find((f) => f.proname === 'module_roles_guard_hierarchy')
  check('activity_rollup_apply exists, security definer', !!fa?.secdef)
  check('activity_rollup_apply keeps search_path=public and lock_timeout=1s',
    !!fa?.config?.includes('search_path=public') && !!fa?.config?.includes('lock_timeout=1s'), JSON.stringify(fa?.config))
  check('Fix A body: the 64 cap and the advisory lock are present',
    !!fa && /v_distinct >= 64/.test(fa.body) && /pg_advisory_xact_lock/.test(fa.body))
  check('module_roles_guard_hierarchy exists, security definer, search_path=public',
    !!fb?.secdef && !!fb?.config?.includes('search_path=public'), JSON.stringify(fb?.config))
  check('Fix B body: the active-member rule is present (INSERT and UPDATE = 2 occurrences)',
    !!fb && (fb.body.match(/active member of this organization/g) ?? []).length === 2)
  check('Fix B body: the service/superadmin/org-admin bypass is still there (pre-invites depend on it)',
    !!fb && /if auth\.uid\(\) is null/.test(fb.body) && /is_org_admin/.test(fb.body))

  const trig = await sql<{ tgname: string; rel: string; fn: string }[]>`
    select t.tgname, t.tgrelid::regclass::text as rel, p.proname as fn
    from pg_trigger t join pg_proc p on p.oid = t.tgfoid
    where not t.tgisinternal and p.proname in ('activity_rollup_apply', 'module_roles_guard_hierarchy')`
  check('trigger activity_events_rollup is BOUND to activity_events',
    trig.some((t) => t.fn === 'activity_rollup_apply' && t.rel === 'activity_events'), JSON.stringify(trig))
  check('trigger module_roles_guard_hierarchy is BOUND to module_roles',
    trig.some((t) => t.fn === 'module_roles_guard_hierarchy' && t.rel === 'module_roles'), JSON.stringify(trig))

  const acl = await sql<{ fn: string; role: string; can: boolean }[]>`
    select f.fn, r.role, has_function_privilege(r.role, ('public.' || f.fn || '()')::regprocedure, 'EXECUTE') as can
    from (values ('activity_rollup_apply'), ('module_roles_guard_hierarchy')) f(fn)
    cross join (values ('anon'), ('authenticated'), ('service_role'), ('postgres')) r(role)`
  check('CONTROL: postgres holds EXECUTE on both (the ACL read works)',
    acl.filter((a) => a.role === 'postgres' && a.can).length === 2)
  check('no api role holds EXECUTE on either trigger function',
    acl.filter((a) => a.role !== 'postgres' && a.can).length === 0, JSON.stringify(acl.filter((a) => a.can)))

  // -------------------------------------------------------------------------
  // Fixtures: one org with >= 2 plain ACTIVE members, and one account outside it.
  const fx = await sql<{ org_id: string; s: string; m: string }[]>`
    select m1.org_id, m1.user_id as s, m2.user_id as m
    from org_members m1
    join org_members m2 on m2.org_id = m1.org_id and m2.user_id <> m1.user_id
    join auth.users u1 on u1.id = m1.user_id
    join auth.users u2 on u2.id = m2.user_id
    where m1.status = 'active' and m2.status = 'active' and m1.role = 'member' and m2.role = 'member'
      and lower(u1.email) <> 'grace@demo.local' and lower(u2.email) <> 'grace@demo.local'
    order by m1.org_id, m1.user_id, m2.user_id
    limit 1`
  const out = fx[0]
    ? await sql<{ id: string }[]>`
        select u.id from auth.users u
        where not exists (select 1 from org_members m where m.org_id = ${fx[0].org_id} and m.user_id = u.id)
          and lower(u.email) <> 'grace@demo.local'
        order by u.id
        limit 1`
    : []
  check('CONTROL: fixtures found (an org with two plain active members, and an outsider)', !!fx[0] && !!out[0])
  if (!fx[0] || !out[0]) throw new Error('no fixtures — cannot probe')
  const { org_id: P, s: S, m: M } = fx[0]
  const OUT = out[0].id

  const actAs = (tx: postgres.TransactionSql, uid: string) => tx.unsafe(
    `set local role authenticated; select set_config('request.jwt.claims', '${JSON.stringify({ sub: uid, role: 'authenticated' })}', true)`)
  const asOwner = (tx: postgres.TransactionSql) => tx.unsafe(`reset role; select set_config('request.jwt.claims', '', true)`)
  const attempt = async (tx: postgres.TransactionSql, fn: () => Promise<unknown>): Promise<string | null> => {
    try { await tx.savepoint(async () => { await fn() }); return null } catch (e) { return (e as Error).message }
  }

  try {
    await sql.begin(async (tx) => {
      // Never wait long on a lock a real user holds, never run long.
      await tx.unsafe(`set local lock_timeout = '2s'; set local statement_timeout = '20s'`)
      // -----------------------------------------------------------------------
      console.log('\n[2] Fix A behaviour (as a real plain member, rolled back)')
      const tag = `zz${Math.random().toString(36).slice(2, 8)}`
      await actAs(tx, S)
      const ctl = await attempt(tx, () => tx`insert into activity_events (org_id, module_key, action) values (${P}, 'classroom', ${`${tag}.control`})`)
      check('CONTROL: the member records an ordinary action', ctl === null, ctl ?? '')
      const flood = await attempt(tx, () => tx.unsafe(
        `insert into activity_events (org_id, module_key, action)
         select '${P}', 'classroom', '${tag}.a' || g from generate_series(1, 70) g`))
      check('70 NEW distinct actions in ONE statement -> refused', flood !== null && /too many distinct actions/.test(flood), flood ?? 'INSERT succeeded')
      await asOwner(tx)
      const [r] = await tx<{ n: number }[]>`select count(*)::int as n from activity_rollup
        where org_id = ${P} and user_id = ${S} and module_key = 'classroom' and action like ${tag + '.a%'}`
      check('...and left ZERO of its rollup rows behind', r!.n === 0, `${r!.n} rows`)

      // -----------------------------------------------------------------------
      console.log('\n[3] Fix B behaviour (a plain member made vm admin in-transaction, rolled back)')
      // Module enablement is not consulted by module_caller_can_manage_seat or
      // the guard, so org_modules is not touched.
      await tx`delete from module_roles where org_id = ${P} and module_key = 'visual-messaging' and user_id in (${M}, ${OUT})`
      await tx`insert into module_roles (org_id, user_id, module_key, role) values (${P}, ${S}, 'visual-messaging', 'admin') on conflict do nothing`
      await actAs(tx, S)
      const [adm] = await tx<{ v: boolean }[]>`select public.is_org_admin(${P}) as v`
      check('CONTROL: the actor is NOT an org admin (else the refusal is vacuous)', adm!.v === false)
      const okM = await attempt(tx, () => tx`insert into module_roles (org_id, user_id, module_key, role) values (${P}, ${M}, 'visual-messaging', 'moderator')`)
      check('CONTROL: vm admin gives moderator to an ACTIVE member -> granted', okM === null, okM ?? '')
      const noOut = await attempt(tx, () => tx`insert into module_roles (org_id, user_id, module_key, role) values (${P}, ${OUT}, 'visual-messaging', 'moderator')`)
      check('vm admin gives moderator to a NON-member -> refused', noOut !== null && /active member of this organization/.test(noOut), noOut ?? 'INSERT succeeded')
      // The dormant-then-live case proper: a PENDING (invited, not accepted) seat.
      await asOwner(tx)
      await tx`insert into org_members (org_id, user_id, role, status) values (${P}, ${OUT}, 'member', 'pending')`
      await actAs(tx, S)
      const noPend = await attempt(tx, () => tx`insert into module_roles (org_id, user_id, module_key, role) values (${P}, ${OUT}, 'visual-messaging', 'moderator')`)
      check('vm admin gives moderator to a PENDING invitee -> refused', noPend !== null && /active member of this organization/.test(noPend), noPend ?? 'INSERT succeeded')

      // -----------------------------------------------------------------------
      console.log('\n[4] Option A (20261204030000): leaving removes your module roles (rolled back)')
      await asOwner(tx)
      const [tb] = await tx<{ n: number }[]>`
        select count(*)::int as n from pg_trigger t join pg_proc p on p.oid = t.tgfoid
        where not t.tgisinternal and p.proname = 'org_members_drop_module_roles'
          and t.tgrelid = 'public.org_members'::regclass`
      check('trigger org_members_drop_module_roles is BOUND to org_members', tb!.n === 1, `${tb!.n}`)
      const [orphans] = await tx<{ n: number }[]>`select count(*)::int as n from module_roles r
        where not exists (select 1 from org_members m where m.org_id = r.org_id and m.user_id = r.user_id)`
      check('STANDING STATE (not before/after evidence): no module_roles row without an org seat', orphans!.n === 0, `${orphans!.n} rows`)
      // M holds moderator from [3]; M now leaves BY THEMSELVES (not an admin).
      const [held] = await tx<{ n: number }[]>`select count(*)::int as n from module_roles where org_id = ${P} and user_id = ${M}`
      check('CONTROL: the leaver holds a module role before leaving', held!.n >= 1, `${held!.n}`)
      await actAs(tx, M)
      let leftRows = -1
      const leave = await attempt(tx, async () => { leftRows = (await tx`delete from org_members where org_id = ${P} and user_id = ${M}`).count })
      check('a plain member holding a role can LEAVE by themselves (exactly 1 seat deleted)', leave === null && leftRows === 1, leave ?? `${leftRows} rows`)
      const [uid] = await tx<{ u: string | null }[]>`select auth.uid()::text as u`
      check('the caller identity is restored after the trigger', uid!.u === M, `${uid!.u}`)
      await asOwner(tx)
      const [gone] = await tx<{ n: number }[]>`select count(*)::int as n from module_roles where org_id = ${P} and user_id = ${M}`
      check('...and their module roles in that org are gone', gone!.n === 0, `${gone!.n} rows`)

      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback)) throw e
  }
  console.log('\n  (all probe writes rolled back)')
} finally {
  await sql.end()
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
