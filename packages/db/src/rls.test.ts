import { readFileSync } from 'node:fs'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, beforeAll, afterAll, afterEach } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import postgres from 'postgres'
import {
  dataBrowserDeclarations,
  getModule,
  moduleRegistry,
  viewAsCompleteness,
  viewAsTabsFor,
} from '@platform/core'

// RLS isolation test (M0 acceptance, docs/04): a user in org B must see
// nothing of org A. Runs against the seeded local stack:
//   pnpm dev (once)  →  pnpm seed  →  pnpm --filter @platform/db test
const url = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321'
const anonKey = process.env.SUPABASE_ANON_KEY ?? ''

async function signIn(email: string): Promise<SupabaseClient> {
  const client = createClient(url, anonKey, { auth: { persistSession: false } })
  const { error } = await client.auth.signInWithPassword({ email, password: 'password123' })
  if (error) throw new Error(`Sign-in failed for ${email}: ${error.message} (did you seed?)`)
  return client
}

// Slice 3 (20260727010000): an admin adding a member now creates a PENDING
// invite; the invitee is not a real member (no read/authority) until THEY
// accept. Test setups that need an active member must invite THEN accept — this
// signs in as the invitee and accepts. Tolerant of "already active" so a re-run
// against a not-freshly-reseeded stack doesn't spuriously fail.
async function acceptInviteAs(email: string, orgId: string) {
  const c = await signIn(email)
  const { error } = await c.rpc('org_accept_invite', { check_org_id: orgId })
  if (error && !/no pending invitation/i.test(error.message)) {
    throw new Error(`accept invite failed for ${email} in ${orgId}: ${error.message}`)
  }
}

// A FIXTURE-ONLY id resolver (docs/22). Until the email slice, a test resolved
// a demo user by `profiles.select('user_id').eq('email', …)` — which worked
// precisely because every co-member could read every address, i.e. because of
// the bug. That read no longer exists, and `service_role` cannot read
// `auth.users` either (docs/22 §2.2), so a fixture that needs an id by address
// uses the OWNER connection — the same escape hatch the phase-2 login cleanup
// already uses. It is deliberately NOT available to any product code path.
const ownerDbUrl = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
async function userIdOf(email: string): Promise<string> {
  const sql = postgres(ownerDbUrl, { prepare: false, max: 1 })
  try {
    const rows = await sql`select id from auth.users where lower(email) = lower(${email})`
    if (rows.length !== 1) throw new Error(`userIdOf(${email}): expected 1 row, got ${rows.length} (did you seed?)`)
    return rows[0]!.id as string
  } finally {
    await sql.end()
  }
}

let alice: SupabaseClient
let bob: SupabaseClient
let orgtest: SupabaseClient

beforeAll(async () => {
  if (!anonKey) throw new Error('SUPABASE_ANON_KEY not set — run `pnpm dev` once to generate .env')
  alice = await signIn('alice@demo.local')
  bob = await signIn('bob@demo.local')
  orgtest = await signIn('orgtest@demo.local')
})

describe('tenancy isolation', () => {
  it('alice sees only her own orgs', async () => {
    const { data } = await alice.from('orgs').select('slug')
    // The orgs alice administers across the module seeds (classroom, synagogue,
    // matchmaking, nail salon, speed dating) plus the dedicated M0 stub-module
    // proof org — and nothing else (excludes demo-b).
    expect(data?.map((o) => o.slug).sort()).toEqual([
      'demo-a',
      'demo-dating',
      'demo-match',
      'demo-salon',
      'demo-shul',
      'demo-visual',
      'platform-self-test',
    ])
  })

  it('bob sees only his own org', async () => {
    const { data } = await bob.from('orgs').select('slug')
    expect(data?.map((o) => o.slug)).toEqual(['demo-b'])
  })

  it("bob cannot read org A's entitlements", async () => {
    const { data } = await bob.from('org_modules').select('org_id, module_key')
    expect(data).toEqual([])
  })

  it("bob cannot read org A's memberships", async () => {
    const { data: aliceRows } = await alice.from('org_members').select('org_id')
    const { data: bobRows } = await bob.from('org_members').select('org_id')
    const aliceOrg = aliceRows?.[0]?.org_id
    expect(aliceOrg).toBeTruthy()
    expect(bobRows?.some((r) => r.org_id === aliceOrg)).toBe(false)
  })

  it('bob cannot grant himself an entitlement', async () => {
    const { data: bobOrg } = await bob.from('orgs').select('id').single()
    const { error } = await bob
      .from('org_modules')
      .insert({ org_id: bobOrg!.id, module_key: 'stub', enabled: true })
    expect(error).not.toBeNull()
  })

  it('bob cannot read other profiles', async () => {
    // Was `select('email')` until the email slice. Same property, expressed on
    // the column that still exists: bob shares no org with anyone, so
    // `profiles_select_shared_org` adds nothing and only his own row comes back.
    const { data } = await bob.from('profiles').select('display_name')
    expect(data?.map((p) => p.display_name)).toEqual(['Bob B'])
  })

  it('NOBODY can read an email address out of profiles — the column is gone (docs/22)', async () => {
    // The acceptance test of the whole slice, as an RLS case. `profiles.email`
    // was a write-once copy of `auth.users.email` that no trigger ever
    // refreshed, and `profiles_select_shared_org` handed the WHOLE ROW to any
    // co-member — a policy filters rows, never columns.
    const { error } = await bob.from('profiles').select('email')
    expect(error?.code, 'profiles.email must not exist').toBe('42703')

    // CONTROL (docs/03 vacuity rule): the same client, the same table, a
    // column that DOES exist — so the 42703 above is about the column and not
    // about a broken client, an expired token or an empty table.
    const { data: control, error: controlErr } = await bob.from('profiles').select('display_name')
    expect(controlErr).toBeNull()
    expect((control ?? []).length).toBeGreaterThan(0)
  })

  it('settings and is_superadmin left profiles too, into the private companion row', async () => {
    for (const col of ['settings', 'is_superadmin']) {
      const { error } = await bob.from('profiles').select(col)
      expect(error?.code, `profiles.${col} must not exist`).toBe('42703')
    }
    // CONTROL: they exist on `user_private`, and bob reads exactly ONE row —
    // his own. A second row would mean the companion table had become a new
    // directory, which is the failure this whole design exists to prevent.
    const bobId = (await bob.auth.getUser()).data.user!.id
    const { data, error } = await bob.from('user_private').select('user_id, settings, is_superadmin')
    expect(error).toBeNull()
    expect(data?.map((r) => r.user_id)).toEqual([bobId])
  })

  it('bob cannot make himself superadmin', async () => {
    // `is_superadmin` now lives on `user_private`, where `authenticated` holds
    // a COLUMN-SCOPED update grant on `settings` ALONE — so the write is
    // refused by a privilege, not merely by a policy.
    const bobId = (await bob.auth.getUser()).data.user!.id
    const { error } = await bob.from('user_private').update({ is_superadmin: true }).eq('user_id', bobId)
    expect(error, 'a self-promotion write must be refused outright').not.toBeNull()

    const { data } = await bob.from('user_private').select('is_superadmin').eq('user_id', bobId).single()
    expect(data?.is_superadmin).toBe(false)

    // CONTROL: the row IS writable by him for the column he is granted, so the
    // rejection above is about `is_superadmin` and not about the row being
    // read-only or invisible to him.
    const { error: allowed } = await bob.from('user_private').update({ settings: {} }).eq('user_id', bobId)
    expect(allowed, 'bob must still be able to write his own settings').toBeNull()
  })
})

// Org self-management (2026-07-12, docs/03 "Control hierarchy"): org owners/
// admins can now manage their own org's membership + module roles directly
// (previously superadmin-only). Exercised entirely on the dedicated
// Platform Self-Test org (alice=admin, orgtest=member) so it can't collide
// with any other test's assumptions about who belongs to which org.
describe('org self-management', () => {
  async function selfTestOrgId(client: SupabaseClient) {
    const { data } = await client.from('orgs').select('id').eq('slug', 'platform-self-test').single()
    return data!.id as string
  }

  it('org_find_user_by_email answers ONLY the superadmin — an org admin gets nothing (20261016010000)', async () => {
    const orgId = await selfTestOrgId(alice)
    // An org admin used to be able to ask whether ANY address has an account
    // (docs/25 §4.3). Since pending invites, org admins invite by address and
    // never learn that, so this lookup is the Owner Console's alone.
    const { data: asOrgAdmin } = await alice.rpc('org_find_user_by_email', {
      check_org_id: orgId,
      target_email: 'orgtest@demo.local',
    })
    expect(asOrgAdmin ?? [], 'an org admin learned that an account exists').toEqual([])

    const superadmin = await signIn('owner@demo.local')
    const { data: found } = await superadmin.rpc('org_find_user_by_email', {
      check_org_id: orgId,
      target_email: 'orgtest@demo.local',
    })
    expect(found?.[0]?.user_id, 'CONTROL: the superadmin still resolves it').toBe(await userIdOf('orgtest@demo.local'))

    // A LOOKUP NEVER CONFIRMS A NAME (docs/22 decision 3, §15.2). The founder
    // was asked whether a mistyped address should prompt "did you mean Sarah
    // Cohen?" and said no, so the lookup answers EXISTENCE and nothing else.
    // Asserted as the absence of the keys, with the presence of `user_id`
    // immediately above as the control that the row is real.
    expect(Object.keys(found![0]!)).toEqual(['user_id'])

    const { data: notFound } = await bob.rpc('org_find_user_by_email', {
      check_org_id: orgId,
      target_email: 'orgtest@demo.local',
    })
    expect(notFound ?? []).toEqual([])
  })

  it('alice can add a new member to an org she admins (id from the fixture resolver)', async () => {
    const orgId = await selfTestOrgId(alice)
    const bobUserId = await userIdOf('bob@demo.local')
    const { error } = await alice.from('org_members').upsert({ org_id: orgId, user_id: bobUserId, role: 'member' })
    expect(error).toBeNull()
    // cleanup — leave the fixture org as it was for other tests
    await alice.from('org_members').delete().eq('org_id', orgId).eq('user_id', bobUserId)
  })

  it('an owner can promote a member to admin and demote back', async () => {
    const orgId = await selfTestOrgId(alice)
    const orgtestUserId = await userIdOf('orgtest@demo.local')
    const { error: promoteErr } = await alice
      .from('org_members')
      .update({ role: 'admin' })
      .eq('org_id', orgId)
      .eq('user_id', orgtestUserId)
    expect(promoteErr).toBeNull()
    const { error: demoteErr } = await alice
      .from('org_members')
      .update({ role: 'member' })
      .eq('org_id', orgId)
      .eq('user_id', orgtestUserId)
    expect(demoteErr).toBeNull()
  })

  it('alice cannot write org_members for an org she does NOT admin', async () => {
    const { data: bobOrg } = await bob.from('orgs').select('id').eq('slug', 'demo-b').single()
    const { data: aliceUser } = await alice.auth.getUser()
    const { error } = await alice
      .from('org_members')
      .upsert({ org_id: bobOrg!.id, user_id: aliceUser.user!.id, role: 'member' })
    expect(error).not.toBeNull()
  })

  it('a plain member cannot demote the owner of their own org', async () => {
    const orgId = await selfTestOrgId(alice)
    const { data: aliceUser } = await alice.auth.getUser()
    // Postgres RLS quirk: an UPDATE whose USING clause excludes every
    // matching row succeeds with zero rows affected — it does not error
    // the way a blocked INSERT's WITH CHECK does. So the real assertion is
    // "the row didn't change," not "the call errored."
    await orgtest
      .from('org_members')
      .update({ role: 'member' })
      .eq('org_id', orgId)
      .eq('user_id', aliceUser.user!.id)
    const { data: stillOwner } = await alice
      .from('org_members')
      .select('role')
      .eq('org_id', orgId)
      .eq('user_id', aliceUser.user!.id)
      .single()
    expect(stillOwner?.role).toBe('owner')
  })

  it('the sole owner of an org cannot demote or remove themselves', async () => {
    const orgId = await selfTestOrgId(alice)
    const { data: aliceUser } = await alice.auth.getUser()
    const { error: demoteErr } = await alice
      .from('org_members')
      .update({ role: 'member' })
      .eq('org_id', orgId)
      .eq('user_id', aliceUser.user!.id)
    expect(demoteErr).not.toBeNull()

    const { error: deleteErr } = await alice
      .from('org_members')
      .delete()
      .eq('org_id', orgId)
      .eq('user_id', aliceUser.user!.id)
    expect(deleteErr).not.toBeNull()
  })

  it('org role hierarchy: each level manages only strictly-below levels (20260717010000)', async () => {
    // Fixture: alice = OWNER, orgtest = member of platform-self-test.
    const orgId = await selfTestOrgId(alice)
    const { data: aliceUser } = await alice.auth.getUser()
    const orgtestId = await userIdOf('orgtest@demo.local')
    // bob's id via the fixture resolver (alice & bob share no org otherwise,
    // and since 20261016010000 an org admin cannot look up an address).
    const bobId = await userIdOf('bob@demo.local')

    // Owner can create an admin (member -> admin).
    expect(
      (await alice.from('org_members').update({ role: 'admin' }).eq('org_id', orgId).eq('user_id', orgtestId)).error,
    ).toBeNull()
    // Owner CANNOT create an owner — only a superadmin can (3 not > 3).
    expect(
      (await alice.from('org_members').update({ role: 'owner' }).eq('org_id', orgId).eq('user_id', orgtestId)).error,
    ).not.toBeNull()

    // Add bob as a plain member (owner adding a member).
    expect((await alice.from('org_members').upsert({ org_id: orgId, user_id: bobId, role: 'member' })).error).toBeNull()

    // Admin (orgtest) CANNOT promote a member up to admin (can't mint a peer).
    expect(
      (await orgtest.from('org_members').update({ role: 'admin' }).eq('org_id', orgId).eq('user_id', bobId)).error,
    ).not.toBeNull()

    // Admin CANNOT demote/remove the owner above them (alice stays owner).
    await orgtest.from('org_members').update({ role: 'member' }).eq('org_id', orgId).eq('user_id', aliceUser.user!.id)
    const { data: aliceRow } = await alice
      .from('org_members')
      .select('role')
      .eq('org_id', orgId)
      .eq('user_id', aliceUser.user!.id)
      .single()
    expect(aliceRow?.role).toBe('owner')

    // Admin cannot touch ANOTHER admin: promote bob to admin (owner action),
    // then orgtest (admin) can't demote bob (admin) — the equal-rank block
    // that answers "can an admin touch another admin?" = no.
    await alice.from('org_members').update({ role: 'admin' }).eq('org_id', orgId).eq('user_id', bobId)
    expect(
      (await orgtest.from('org_members').update({ role: 'member' }).eq('org_id', orgId).eq('user_id', bobId)).error,
    ).not.toBeNull()

    // Owner's OWN seat is blocked even though a second manager (orgtest) exists
    // — proves the self-block is the hierarchy rule, not the last-admin floor.
    expect(
      (await alice.from('org_members').update({ role: 'admin' }).eq('org_id', orgId).eq('user_id', aliceUser.user!.id)).error,
    ).not.toBeNull()

    // Restore the fixture: remove bob, orgtest back to member.
    await alice.from('org_members').delete().eq('org_id', orgId).eq('user_id', bobId)
    await alice.from('org_members').update({ role: 'member' }).eq('org_id', orgId).eq('user_id', orgtestId)
  })

  it('alice can grant a module role to orgtest for a module enabled on her org', async () => {
    const orgId = await selfTestOrgId(alice)
    const orgtestUserId = await userIdOf('orgtest@demo.local')
    const { error } = await alice.from('module_roles').upsert(
      {
        org_id: orgId,
        user_id: orgtestUserId,
        module_key: 'stub',
        role: 'user',
      },
      { onConflict: 'org_id,user_id,module_key,role,scope_ref' },
    )
    expect(error).toBeNull()

    const { data: mine } = await orgtest.from('module_roles').select('role').eq('module_key', 'stub')
    expect(mine?.map((r) => r.role)).toContain('user')
  })
})

// Org invite-accept (slice 3, 20260727010000): being added to an org creates a
// PENDING invite that is INVISIBLE and INERT until the invited user accepts.
// The tenancy properties CI must protect: a pending invitee reads nothing and
// can do nothing in the org; only the invitee (never an admin) can activate the
// seat; a module grant to a pending user confers no authority until acceptance.
describe('org invite-accept (slice 3)', () => {
  let pstId: string
  let shulId: string
  let demoAId: string
  let bobId: string
  let charlieId: string
  let owner: SupabaseClient // superadmin (owner@demo.local is superadmin locally)

  beforeAll(async () => {
    owner = await signIn('owner@demo.local')
    pstId = (await alice.from('orgs').select('id').eq('slug', 'platform-self-test').single()).data!.id
    shulId = (await alice.from('orgs').select('id').eq('slug', 'demo-shul').single()).data!.id
    demoAId = (await alice.from('orgs').select('id').eq('slug', 'demo-a').single()).data!.id
    bobId = await userIdOf('bob@demo.local')
    charlieId = await userIdOf('charlie@demo.local')
  })

  // Leave no trace between tests: bob is a shared global fixture (admin of
  // demo-b), so every test that touches his membership cleans up across all
  // three orgs it might have used, plus any test-created grants/entities.
  afterEach(async () => {
    for (const org of [pstId, shulId, demoAId]) {
      await alice.from('module_roles').delete().eq('org_id', org).eq('user_id', bobId)
      await alice.from('org_members').delete().eq('org_id', org).eq('user_id', bobId)
    }
    // ONLY the global grant this block creates — never charlie's SEED-scoped
    // student grant (scope_ref = the Stats-101 class node), which the classroom
    // e2e depends on.
    await alice.from('module_roles').delete().eq('org_id', demoAId).eq('user_id', charlieId).eq('module_key', 'classroom').is('scope_ref', null)
    await alice.from('syn_schedule_types').delete().eq('org_id', shulId).eq('name', 'RLS Invite Sheet')
    const { data: leftover } = await alice.from('cls_courses').select('id, scope_node_id').eq('org_id', demoAId).eq('name', 'RLS Invite Course')
    for (const c of leftover ?? []) {
      await alice.from('cls_courses').delete().eq('id', c.id)
      if (c.scope_node_id) await alice.from('module_scope_nodes').delete().eq('id', c.scope_node_id)
    }
  })

  it('an invited user is pending, invisible, and inert until they accept', async () => {
    expect((await alice.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member' })).error).toBeNull()

    // The insert lands as a pending invite (server-forced, regardless of input).
    const { data: seat } = await alice
      .from('org_members')
      .select('status, invited_by')
      .eq('org_id', pstId)
      .eq('user_id', bobId)
      .single()
    expect(seat?.status).toBe('pending')
    const { data: aliceUser } = await alice.auth.getUser()
    expect(seat?.invited_by).toBe(aliceUser.user!.id) // inviter server-stamped

    // Bob cannot see the org, its entitlements, or its other members…
    expect((await bob.from('orgs').select('id').eq('id', pstId)).data?.length).toBe(0)
    expect((await bob.from('org_modules').select('module_key').eq('org_id', pstId)).data?.length).toBe(0)
    const { data: bobSeesMembers } = await bob.from('org_members').select('user_id').eq('org_id', pstId)
    expect(bobSeesMembers?.map((r) => r.user_id)).toEqual([bobId]) // only his own invite row (select_self)
    // …and gains no cross-member profile visibility (shares_org_with is active-only).
    // Was `select('email')`; the address is gone, so the same property is
    // asserted on the name — which is the field a co-member DOES get, and so is
    // the stronger test of "shares_org_with is active-only" anyway.
    const { data: profs } = await bob.from('profiles').select('display_name')
    expect(profs?.map((p) => p.display_name)).not.toContain('Org Test')

    // But he DOES see the invite via the narrow name-only definer.
    const { data: invites } = await bob.rpc('org_my_pending_invites')
    const inv = (invites ?? []).find((i: { org_id: string }) => i.org_id === pstId)
    expect(inv?.org_name).toBe('Platform Self-Test')
    expect(inv?.invited_role).toBe('member')
  })

  it('org_member_profiles: an admin reads a pending invitee\'s identity; a non-admin gets nothing', async () => {
    await alice.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member' })
    // Alice (org admin) can see bob's name/email even though he's pending and
    // shares_org_with would hide him.
    const { data: asAdmin } = await alice.rpc('org_member_profiles', { check_org_id: pstId })
    expect((asAdmin ?? []).some((r: { email: string }) => r.email === 'bob@demo.local')).toBe(true)
    // Bob (pending, not an admin of pst) gets zero rows.
    const { data: asBob } = await bob.rpc('org_member_profiles', { check_org_id: pstId })
    expect(asBob ?? []).toEqual([])
  })

  it('an admin cannot force-activate an invite — only the invitee accepts (consent)', async () => {
    await alice.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member' })

    // Alice (org admin) trying to flip bob to active on his behalf is rejected.
    const { error } = await alice
      .from('org_members')
      .update({ status: 'active' })
      .eq('org_id', pstId)
      .eq('user_id', bobId)
    expect(error).not.toBeNull()

    const { data: seat } = await alice
      .from('org_members')
      .select('status')
      .eq('org_id', pstId)
      .eq('user_id', bobId)
      .single()
    expect(seat?.status).toBe('pending')
  })

  it('accepting makes the invitee a real member; then a plain member can leave', async () => {
    await alice.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member' })

    // Before accept: invisible. After accept: visible + a real member.
    expect((await bob.from('orgs').select('id').eq('id', pstId)).data?.length).toBe(0)
    expect((await bob.rpc('org_accept_invite', { check_org_id: pstId })).error).toBeNull()
    expect((await bob.from('orgs').select('id').eq('id', pstId)).data?.length).toBe(1)

    // A plain member may leave their own seat (self-DELETE carve-out).
    expect(
      (await bob.from('org_members').delete().eq('org_id', pstId).eq('user_id', bobId)).error,
    ).toBeNull()
    expect((await bob.from('orgs').select('id').eq('id', pstId)).data?.length).toBe(0)
  })

  it('an invitee can decline (self-delete their pending row)', async () => {
    await alice.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member' })
    expect(
      (await bob.from('org_members').delete().eq('org_id', pstId).eq('user_id', bobId)).error,
    ).toBeNull()
    const { data: invites } = await bob.rpc('org_my_pending_invites')
    expect((invites ?? []).some((i: { org_id: string }) => i.org_id === pstId)).toBe(false)
  })

  it('accepting with no pending invite errors', async () => {
    // Bob has no pending invite to demo-a → the definer refuses.
    const { error } = await bob.rpc('org_accept_invite', { check_org_id: demoAId })
    expect(error).not.toBeNull()
  })

  it('an active admin cannot self-remove (must ask a co-admin)', async () => {
    // Invite bob, accept, promote to admin (alice, owner). His own seat is then
    // untouchable by himself even though carve-out (b) covers pending/member.
    await alice.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member' })
    await bob.rpc('org_accept_invite', { check_org_id: pstId })
    expect(
      (await alice.from('org_members').update({ role: 'admin' }).eq('org_id', pstId).eq('user_id', bobId)).error,
    ).toBeNull()
    // Bob (active admin) cannot delete his own seat.
    expect(
      (await bob.from('org_members').delete().eq('org_id', pstId).eq('user_id', bobId)).error,
    ).not.toBeNull()
    const { data: still } = await alice
      .from('org_members')
      .select('role, status')
      .eq('org_id', pstId)
      .eq('user_id', bobId)
      .single()
    expect(still?.status).toBe('active') // still there
  })

  it('a module grant confers NO authority while the holder is a pending invite', async () => {
    // Bob is invited to the synagogue org as a plain member (pending) AND granted
    // the 'maker' module role. The grant must be inert until he accepts.
    await alice.from('org_members').insert({ org_id: shulId, user_id: bobId, role: 'member' })
    expect(
      (await alice
        .from('module_roles')
        .insert({ org_id: shulId, user_id: bobId, module_key: 'synagogue-schedules', role: 'maker' })).error,
    ).toBeNull()

    // Pending: syn_can_write() (now active-gated via has_module_role) refuses the write.
    expect(
      (await bob.from('syn_schedule_types').insert({ org_id: shulId, name: 'RLS Invite Sheet' })).error,
    ).not.toBeNull()

    // Accept → the same maker grant now works.
    expect((await bob.rpc('org_accept_invite', { check_org_id: shulId })).error).toBeNull()
    expect(
      (await bob.from('syn_schedule_types').insert({ org_id: shulId, name: 'RLS Invite Sheet' })).error,
    ).toBeNull()
  })

  it('a pending OWNER/ADMIN invite cannot write module data (syn_can_write leak closed)', async () => {
    // The specific inline-org_members leak: syn_can_write took owner/admin without
    // a status filter. Invite bob as ADMIN (pending) — he must NOT be able to write.
    await alice.from('org_members').insert({ org_id: shulId, user_id: bobId, role: 'admin' })
    const { data: seat } = await alice
      .from('org_members')
      .select('status, role')
      .eq('org_id', shulId)
      .eq('user_id', bobId)
      .single()
    expect(seat).toMatchObject({ status: 'pending', role: 'admin' })

    expect(
      (await bob.from('syn_schedule_types').insert({ org_id: shulId, name: 'RLS Invite Sheet' })).error,
    ).not.toBeNull()
  })

  it('a pending professor cannot reach the classroom coarse gate (cls_can_manage)', async () => {
    // cls_can_manage backs the classroom Storage buckets (student PII) + course
    // insert. Its module_roles arm is now active-gated, so a pending professor
    // cannot insert a course (nor, by the same gate, read the storage buckets).
    await alice.from('org_members').insert({ org_id: demoAId, user_id: bobId, role: 'member' })
    await alice.from('module_roles').insert({ org_id: demoAId, user_id: bobId, module_key: 'classroom', role: 'professor' })

    expect(
      (await bob.from('cls_courses').insert({ org_id: demoAId, name: 'RLS Invite Course' })).error,
    ).not.toBeNull()

    // Accept → the same professor grant now works.
    expect((await bob.rpc('org_accept_invite', { check_org_id: demoAId })).error).toBeNull()
    expect(
      (await bob.from('cls_courses').insert({ org_id: demoAId, name: 'RLS Invite Course' })).error,
    ).toBeNull()
  })

  it('a pending manager cannot staff other users (shared module_roles write path)', async () => {
    // module_has_manager_grant / module_caller_can_manage_seat are the SHARED
    // module_roles write authority. A pending "professor" must not be able to
    // grant roles to OTHER users until they accept.
    await alice.from('org_members').insert({ org_id: demoAId, user_id: bobId, role: 'member' })
    await alice.from('module_roles').insert({ org_id: demoAId, user_id: bobId, module_key: 'classroom', role: 'professor' })

    const grantCharlie = () =>
      bob.from('module_roles').insert({ org_id: demoAId, user_id: charlieId, module_key: 'classroom', role: 'student' })
    expect((await grantCharlie()).error).not.toBeNull() // pending: no write authority

    expect((await bob.rpc('org_accept_invite', { check_org_id: demoAId })).error).toBeNull()
    expect((await grantCharlie()).error).toBeNull() // active professor: may staff a student
  })

  it('a superadmin may add a member immediately-active (the escape hatch)', async () => {
    // Founder decision 2026-07-27: the platform owner controls everything, so a
    // superadmin can choose to skip the invite and add an ACTIVE member directly.
    expect(
      (await owner.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member', status: 'active' })).error,
    ).toBeNull()
    const { data: seat } = await alice
      .from('org_members')
      .select('status')
      .eq('org_id', pstId)
      .eq('user_id', bobId)
      .single()
    expect(seat?.status).toBe('active')
    // Bob is a real member without accepting anything.
    expect((await bob.from('orgs').select('id').eq('id', pstId)).data?.length).toBe(1)
  })

  it('a superadmin add with no status still defaults to a pending invite', async () => {
    expect((await owner.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member' })).error).toBeNull()
    const { data: seat } = await alice
      .from('org_members')
      .select('status')
      .eq('org_id', pstId)
      .eq('user_id', bobId)
      .single()
    expect(seat?.status).toBe('pending')
  })

  it('an ORG ADMIN cannot force an active add — the guard forces pending', async () => {
    // Alice (owner of pst, not a superadmin) tries to add bob as active directly.
    expect(
      (await alice.from('org_members').insert({ org_id: pstId, user_id: bobId, role: 'member', status: 'active' })).error,
    ).toBeNull() // the insert succeeds…
    const { data: seat } = await alice
      .from('org_members')
      .select('status')
      .eq('org_id', pstId)
      .eq('user_id', bobId)
      .single()
    expect(seat?.status).toBe('pending') // …but lands pending, not active
  })
})

// Nail-salon worker availability (2026-07-16, 20260716010000): the
// sal_worker_has_time_off definer RPC lets a CUSTOMER honor a worker's time
// off at booking without reading sal_worker_time_off (its `reason` is
// operator/self-only). The tenancy property that CI must protect: a
// non-member of the salon's org can never use it to probe a worker's time
// off — they always get `false`, indistinguishable from "no time off".
describe('nail-salon worker availability RPC', () => {
  it('customer gets a truthful overlap answer; non-member always gets false (no cross-tenant probe)', async () => {
    const charlie = await signIn('charlie@demo.local') // salon customer (org member)
    // alice administers demo-salon (operate tier), so she can read the fixtures
    // + the seeded time-off row to compute in/out-of-window probe times.
    const danaId = await userIdOf('dana@demo.local')
    // Take the location FROM the time-off row rather than querying
    // sal_locations for the org's only one. The salon gained a second location
    // (Uptown) on 2026-08-06 and the old `.eq('org_id', …).single()` started
    // returning null, failing this test for a reason unrelated to what it
    // tests. Deriving it is also strictly more correct: the RPC answers a
    // (worker, location) question, and the right location is the one the block
    // being probed actually sits at, not "the org's location".
    const { data: timeOff } = await alice
      .from('sal_worker_time_off')
      .select('starts_at, ends_at, location_id')
      .order('starts_at')
      .limit(1)
      .single()
    expect(timeOff, 'seed must provide a worker time-off block').not.toBeNull()

    const at = (base: string, offsetMs: number) => new Date(new Date(base).getTime() + offsetMs).toISOString()
    const args = (ws: string, we: string) => ({
      check_worker_id: danaId,
      check_location_id: timeOff!.location_id,
      window_start: ws,
      window_end: we,
    })
    const inStart = at(timeOff!.starts_at, 30 * 60000) // 30m into the block
    const inEnd = at(timeOff!.starts_at, 60 * 60000)
    const outStart = at(timeOff!.ends_at, 3 * 3600000) // 3h after it ends
    const outEnd = at(timeOff!.ends_at, 3.5 * 3600000)

    const { data: cIn } = await charlie.rpc('sal_worker_has_time_off', args(inStart, inEnd))
    expect(cIn).toBe(true)
    const { data: cOut } = await charlie.rpc('sal_worker_has_time_off', args(outStart, outEnd))
    expect(cOut).toBe(false)

    // bob is not a member of demo-salon → the SAME real-overlap window is false.
    const { data: bIn } = await bob.rpc('sal_worker_has_time_off', args(inStart, inEnd))
    expect(bIn).toBe(false)

    // And the customer still cannot read the raw rows (reason stays private).
    const { data: raw } = await charlie.from('sal_worker_time_off').select('id')
    expect(raw).toEqual([])
  })
})

// Speed-dating two-sided capacity (2026-07-16, 20260716020000): the
// sd_side_registered_count definer RPC lets a registering participant find
// out how full a side is even though their own RLS session can't see other
// participants' rows. The tenancy property CI must protect: a non-member of
// the event's org always gets 0 and can't probe another org's event sizes.
describe('speed-dating side capacity RPC', () => {
  it('a member counts a side they cannot directly read; a non-member always gets 0', async () => {
    const charlie = await signIn('charlie@demo.local') // demo-dating participant
    // alice organizes demo-dating, so she can set up a fixture event + seat.
    const { data: org } = await alice.from('orgs').select('id').eq('slug', 'demo-dating').single()
    const eventName = 'RLS Capacity Fixture'
    await alice.from('sd_events').delete().eq('org_id', org!.id).eq('name', eventName)
    const { data: event } = await alice
      .from('sd_events')
      .insert({
        org_id: org!.id,
        name: eventName,
        state: 'open',
        format: { sides: { a: { label: 'Men', capacity: 1 }, b: { label: 'Women', capacity: 1 } } },
      })
      .select('id')
      .single()
    const danaId = await userIdOf('dana@demo.local')
    // Seat dana on side 'a' (organizer can insert any participant row).
    await alice.from('sd_participants').insert({
      org_id: org!.id,
      event_id: event!.id,
      user_id: danaId,
      pool_side: 'a',
      status: 'registered',
    })

    // charlie (a DIFFERENT member) can't directly see dana's row...
    const { count: direct } = await charlie
      .from('sd_participants')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', event!.id)
      .eq('pool_side', 'a')
      .eq('status', 'registered')
    expect(direct ?? 0).toBe(0)
    // ...but the RPC gives him the true count.
    const { data: memberCount } = await charlie.rpc('sd_side_registered_count', {
      check_event_id: event!.id,
      check_side: 'a',
    })
    expect(memberCount).toBe(1)

    // bob is not a member of demo-dating → always 0.
    const { data: nonMemberCount } = await bob.rpc('sd_side_registered_count', {
      check_event_id: event!.id,
      check_side: 'a',
    })
    expect(nonMemberCount).toBe(0)

    await alice.from('sd_events').delete().eq('id', event!.id) // cleanup
  })
})

// Module grants scope — slice 1 (2026-07-20, 20260720010000_module_grants_scope).
// Generalizes module_roles into SCOPED grants (user, position, scope) with a
// per-module entity tree and the ported two-branch hierarchy guard (docs/15
// §4/§4.1). The security properties CI must protect, all exercised as real
// users under RLS on the Platform Self-Test org + a dedicated 'usermodel-test'
// module_key so nothing collides with the shipped modules' seeded grants.
describe('module grants scope (slice 1)', () => {
  const MOD = 'usermodel-test'
  let orgId: string
  let demoBId: string
  const uid: Record<string, string> = {}
  const node: Record<string, string> = {}
  let charlie: SupabaseClient
  let dana: SupabaseClient
  let eve: SupabaseClient
  let frank: SupabaseClient

  const errored = (r: { error: unknown }) => r.error != null
  const okWrite = (r: { error: unknown }) => r.error == null
  // Params accept `undefined` because the fixture records are typed
  // Record<string,string> and tsconfig has noUncheckedIndexedAccess on; the
  // values are always present after beforeAll runs.
  const grant = (c: SupabaseClient, user: string | undefined, role: string, scope: string | null | undefined) =>
    c.from('module_roles').insert({ org_id: orgId, module_key: MOD, user_id: user, role, scope_ref: scope })

  beforeAll(async () => {
    charlie = await signIn('charlie@demo.local')
    dana = await signIn('dana@demo.local')
    eve = await signIn('eve@demo.local')
    frank = await signIn('frank@demo.local')

    orgId = (await alice.from('orgs').select('id').eq('slug', 'platform-self-test').single()).data!.id
    demoBId = (await bob.from('orgs').select('id').eq('slug', 'demo-b').single()).data!.id
    uid.alice = (await alice.auth.getUser()).data.user!.id
    for (const e of ['bob', 'charlie', 'dana', 'eve', 'frank']) {
      uid[e] = await userIdOf(`${e}@demo.local`)
      await alice.from('org_members').upsert({ org_id: orgId, user_id: uid[e], role: 'member' })
      await acceptInviteAs(`${e}@demo.local`, orgId) // slice 3: pending -> active
    }
    // Clean fixtures then build the tree: STEM{Math,CS}, Humanities.
    await alice.from('module_roles').delete().eq('org_id', orgId).eq('module_key', MOD)
    await alice.from('module_scope_nodes').delete().eq('org_id', orgId)
    const mk = async (name: string, parent: string | null | undefined) =>
      (await alice
        .from('module_scope_nodes')
        .insert({ org_id: orgId, module_key: MOD, name, parent_id: parent })
        .select('id')
        .single()).data!.id as string
    node.stem = await mk('STEM', null)
    node.math = await mk('Math', node.stem)
    node.cs = await mk('CS', node.stem)
    node.humanities = await mk('Humanities', null)
  })

  afterAll(async () => {
    await alice.from('module_roles').delete().eq('org_id', orgId).eq('module_key', MOD)
    await alice.from('module_scope_nodes').delete().eq('org_id', orgId)
    await bob.from('module_scope_nodes').delete().eq('org_id', demoBId).eq('module_key', MOD)
    for (const e of ['bob', 'charlie', 'dana', 'eve', 'frank']) {
      await alice.from('org_members').delete().eq('org_id', orgId).eq('user_id', uid[e])
    }
  })

  it('path is trigger-computed (client value ignored) and re-parenting is blocked', async () => {
    const { data: injected } = await alice
      .from('module_scope_nodes')
      .insert({ org_id: orgId, module_key: MOD, name: 'Injected', parent_id: node.stem, path: 'HACKED/' })
      .select('id, path')
      .single()
    const { data: stemRow } = await alice.from('module_scope_nodes').select('path').eq('id', node.stem).single()
    expect(injected!.path.startsWith(stemRow!.path)).toBe(true)
    expect(injected!.path.includes('HACKED')).toBe(false)
    // Re-parenting / re-keying is deferred to slice 2 and rejected.
    expect(errored(await alice.from('module_scope_nodes').update({ parent_id: node.humanities }).eq('id', node.math))).toBe(true)
    expect(errored(await alice.from('module_scope_nodes').update({ module_key: 'x' }).eq('id', node.math))).toBe(true)
    await alice.from('module_scope_nodes').delete().eq('id', injected!.id)
  })

  it('scope-node tenancy is validated unconditionally (even for an org admin)', async () => {
    // A node in ANOTHER org, created by that org's own admin.
    const { data: bNode } = await bob
      .from('module_scope_nodes')
      .insert({ org_id: demoBId, module_key: MOD, name: 'B-root' })
      .select('id')
      .single()
    expect(errored(await grant(alice, uid.charlie, 'lead', bNode!.id))).toBe(true) // cross-org pointer
    // A node in a DIFFERENT module of the SAME org.
    const { data: omNode } = await alice
      .from('module_scope_nodes')
      .insert({ org_id: orgId, module_key: 'other-module', name: 'OM' })
      .select('id')
      .single()
    expect(errored(await grant(alice, uid.charlie, 'lead', omNode!.id))).toBe(true) // cross-module pointer
    expect(errored(await grant(alice, uid.charlie, 'lead', '00000000-0000-0000-0000-000000000000'))).toBe(true) // non-existent
  })

  it('slice 2a: multiple SCOPED grants per (user, role) are legal; duplicate GLOBAL is rejected', async () => {
    // alice (org owner) bypasses the ladder, so this exercises the surrogate-PK
    // + NULLS-NOT-DISTINCT identity index (20260723010000), not the guard.
    const g = (scope: string | null | undefined) =>
      alice.from('module_roles').insert({ org_id: orgId, module_key: MOD, user_id: uid.frank, role: 'position', scope_ref: scope })
    // Two DISTINCT scopes, same (user, role) — the new capability (a student in
    // Math AND Bio). Both allowed.
    expect(okWrite(await g(node.math))).toBe(true)
    expect(okWrite(await g(node.cs))).toBe(true)
    // Same scope again → duplicate identity rejected by the unique index.
    expect(errored(await g(node.math))).toBe(true)
    // One GLOBAL grant ok; a second GLOBAL (null scope) rejected — NULLS NOT
    // DISTINCT preserves the old "one global grant per (user, role)" invariant.
    expect(okWrite(await g(null))).toBe(true)
    expect(errored(await g(null))).toBe(true)
    // Upsert of the global grant on the identity target is idempotent (updates).
    expect(
      okWrite(
        await alice
          .from('module_roles')
          .upsert({ org_id: orgId, module_key: MOD, user_id: uid.frank, role: 'position' }, { onConflict: 'org_id,user_id,module_key,role,scope_ref' }),
      ),
    ).toBe(true)
    await alice.from('module_roles').delete().eq('org_id', orgId).eq('module_key', MOD).eq('user_id', uid.frank).eq('role', 'position')
  })

  it('two-branch guard: a non-admin coordinator manages only inside its scope', async () => {
    // Setup (via alice, who bypasses the ladder as org owner).
    expect(okWrite(await grant(alice, uid.eve, 'director', null))).toBe(true)
    expect(okWrite(await grant(alice, uid.bob, 'coordinator', node.stem))).toBe(true)

    // Branch A: director@global appoints coordinator@STEM.
    expect(okWrite(await grant(eve, uid.charlie, 'coordinator', node.stem))).toBe(true)
    // Branch A: coordinator@STEM appoints lead@Math (strictly outranks + covers).
    expect(okWrite(await grant(bob, uid.dana, 'lead', node.math))).toBe(true)
    // Branch A fails: STEM does not cover Humanities.
    expect(errored(await grant(bob, uid.frank, 'lead', node.humanities))).toBe(true)
    // Branch B: coordinator@STEM appoints coordinator@Math (same position, strictly inside).
    expect(okWrite(await grant(bob, uid.frank, 'coordinator', node.math))).toBe(true)
    // Peers: coordinator@STEM cannot appoint coordinator@STEM (same scope not strictly inside; equal rank).
    expect(errored(await grant(bob, uid.eve, 'coordinator', node.stem))).toBe(true)
    // Cannot exceed own rank; a node scope can never cover global.
    expect(errored(await grant(bob, uid.dana, 'director', null))).toBe(true)
    // Own-seat is untouchable.
    expect(
      errored(await bob.from('module_roles').update({ role: 'director' }).eq('org_id', orgId).eq('module_key', MOD).eq('user_id', uid.bob)),
    ).toBe(true)
    // Sibling non-touch: coordinator@Math (frank) cannot remove coordinator@STEM (charlie, its parent).
    expect(
      errored(await frank.from('module_roles').delete().eq('org_id', orgId).eq('module_key', MOD).eq('user_id', uid.charlie).eq('role', 'coordinator')),
    ).toBe(true)
  })

  it('branch B is Coordinator-tier only: a non-admin director cannot self-replicate directors (branch A still works) — founder 2026-07-22', async () => {
    // eve holds director@global (a non-admin org member, set up above). Branch
    // B once let a director mint another director at a sub-scope (global
    // strictly contains STEM); restricting branch B to the Coordinator tier
    // (rank 3) removes that self-replication — a Director must be org-appointed
    // (§2.2), not spawned by another Director. charlie's 'director' slot is free
    // (he only holds coordinator@STEM), so this reaches the guard, not the PK.
    expect(errored(await grant(eve, uid.charlie, 'director', node.stem))).toBe(true)
    // Branch A is untouched: a director still appoints the tier below it.
    // dana's 'coordinator' slot is free (she only holds lead@Math).
    expect(okWrite(await grant(eve, uid.dana, 'coordinator', node.humanities))).toBe(true)
    await alice.from('module_roles').delete().eq('org_id', orgId).eq('module_key', MOD).eq('user_id', uid.dana).eq('role', 'coordinator')
  })

  it('re-point escalation defense: UPDATE checks BOTH old and new scope (docs/15 §4.1 item 1)', async () => {
    // dana holds lead@Math, granted by bob (coordinator@STEM) in the prior test.
    const repoint = (scope: string | null | undefined) =>
      bob.from('module_roles').update({ scope_ref: scope }).eq('org_id', orgId).eq('module_key', MOD).eq('user_id', uid.dana).eq('role', 'lead')
    expect(errored(await repoint(null))).toBe(true) // -> global: rejected
    expect(errored(await repoint(node.humanities))).toBe(true) // -> outside STEM: rejected
    expect(okWrite(await repoint(node.cs))).toBe(true) // Math -> CS, both inside STEM: allowed
    await repoint(node.math) // restore
  })

  it('a scoped grant confers no GLOBAL authority through has_module_role', async () => {
    // dana holds only lead@Math (scoped); eve holds director@global.
    const danaScoped = await dana.rpc('has_module_role', { check_org_id: orgId, check_module_key: MOD, check_role: 'lead' })
    expect(danaScoped.data).toBe(false)
    const eveGlobal = await eve.rpc('has_module_role', { check_org_id: orgId, check_module_key: MOD, check_role: 'director' })
    expect(eveGlobal.data).toBe(true)
    // Additive: an ordinary global grant still resolves TRUE (unchanged behavior).
    await alice.from('module_roles').upsert({ org_id: orgId, user_id: uid.frank, module_key: 'stub', role: 'user' }, { onConflict: 'org_id,user_id,module_key,role,scope_ref' })
    const frankStub = await frank.rpc('has_module_role', { check_org_id: orgId, check_module_key: 'stub', check_role: 'user' })
    expect(frankStub.data).toBe(true)
    await alice.from('module_roles').delete().eq('org_id', orgId).eq('user_id', uid.frank).eq('module_key', 'stub').eq('role', 'user')
  })

  it('last-Director escape hatch: an org admin can empty the sole Director; a non-admin cannot', async () => {
    // eve is the sole director@global. A non-admin cannot remove her; the org owner can.
    expect(
      errored(await bob.from('module_roles').delete().eq('org_id', orgId).eq('module_key', MOD).eq('user_id', uid.eve).eq('role', 'director')),
    ).toBe(true)
    expect(
      okWrite(await alice.from('module_roles').delete().eq('org_id', orgId).eq('module_key', MOD).eq('user_id', uid.eve).eq('role', 'director')),
    ).toBe(true)
  })
})

// Slice 2b (20260724010000): classroom authority is scope-aware. A grant's
// reach is its scope subtree (global = whole module). Verified as REAL users.
describe('classroom scoped authority (slice 2b)', () => {
  let orgA: string
  const uid: Record<string, string> = {}
  const ids: Record<string, string> = {}
  let bobC: SupabaseClient // scoped professor @ CS course
  let charlieC: SupabaseClient // scoped student @ CS class
  let eveC: SupabaseClient // GLOBAL professor (non-admin) — proves global covers all

  const errored = (r: { error: unknown }) => r.error != null
  const okWrite = (r: { error: unknown }) => r.error == null
  const hw = (c: SupabaseClient, classId: string | undefined, title: string) =>
    c.from('cls_homeworks').insert({ org_id: orgA, class_id: classId, title })
  const grant = (c: SupabaseClient, user: string | undefined, role: string, scope: string | null | undefined) =>
    c.from('module_roles').insert({ org_id: orgA, user_id: user, module_key: 'classroom', role, scope_ref: scope })

  beforeAll(async () => {
    bobC = await signIn('bob@demo.local')
    charlieC = await signIn('charlie@demo.local')
    eveC = await signIn('eve@demo.local')
    orgA = (await alice.from('orgs').select('id').eq('slug', 'demo-a').single()).data!.id
    for (const e of ['bob', 'charlie', 'dana', 'eve']) {
      uid[e] = await userIdOf(`${e}@demo.local`)
      await alice.from('org_members').upsert({ org_id: orgA, user_id: uid[e], role: 'member' })
      await acceptInviteAs(`${e}@demo.local`, orgA) // slice 3: pending -> active
    }
    // Two isolated courses + a class each (as alice, org owner → bypass guard).
    const mkCourse = async (name: string) =>
      (await alice.from('cls_courses').insert({ org_id: orgA, name }).select('id, scope_node_id').single()).data!
    const cs = await mkCourse('RLS-CS')
    const bio = await mkCourse('RLS-Bio')
    ids.csCourse = cs.id as string
    ids.csCourseNode = cs.scope_node_id as string
    ids.bioCourse = bio.id as string
    ids.bioCourseNode = bio.scope_node_id as string
    const mkClass = async (courseId: string, name: string) =>
      (await alice.from('cls_classes').insert({ org_id: orgA, course_id: courseId, name }).select('id, scope_node_id').single()).data!
    const csClass = await mkClass(ids.csCourse, 'RLS-CS-Fall')
    const bioClass = await mkClass(ids.bioCourse, 'RLS-Bio-Fall')
    ids.csClass = csClass.id as string
    ids.csClassNode = csClass.scope_node_id as string
    ids.bioClass = bioClass.id as string
    ids.bioClassNode = bioClass.scope_node_id as string
    await alice.from('module_roles').insert([
      { org_id: orgA, user_id: uid.bob, module_key: 'classroom', role: 'professor', scope_ref: ids.csCourseNode },
      { org_id: orgA, user_id: uid.charlie, module_key: 'classroom', role: 'student', scope_ref: ids.csClassNode },
      { org_id: orgA, user_id: uid.eve, module_key: 'classroom', role: 'professor', scope_ref: null },
    ])
  })

  afterAll(async () => {
    await alice.from('module_roles').delete().eq('org_id', orgA).eq('module_key', 'classroom').eq('user_id', uid.eve).is('scope_ref', null)
    await alice.from('cls_courses').delete().in('id', [ids.csCourse, ids.bioCourse]) // cascades classes/homeworks
    // Deleting the course nodes cascades child class nodes AND every scoped grant
    // pinned to them (module_roles.scope_ref ON DELETE CASCADE).
    await alice.from('module_scope_nodes').delete().in('id', [ids.csCourseNode, ids.bioCourseNode])
    await alice.from('org_members').delete().eq('org_id', orgA).eq('user_id', uid.bob)
    await alice.from('org_members').delete().eq('org_id', orgA).eq('user_id', uid.eve)
  })

  it('a scoped professor manages only their own course subtree', async () => {
    // bob = professor@CS course → covers the CS class (course is its ancestor).
    expect(okWrite(await hw(bobC, ids.csClass, 'CS HW'))).toBe(true)
    // …but NOT the Bio class (different subtree).
    expect(errored(await hw(bobC, ids.bioClass, 'Bio HW (should fail)'))).toBe(true)
    // Scoped read: sees the CS course row, not the Bio course row.
    expect((await bobC.from('cls_courses').select('id').eq('id', ids.csCourse)).data?.length).toBe(1)
    expect((await bobC.from('cls_courses').select('id').eq('id', ids.bioCourse)).data?.length).toBe(0)
  })

  it('a GLOBAL professor (non-admin) covers every class — unchanged behavior', async () => {
    // eve holds professor@global (scope null) and is NOT an org admin.
    expect(okWrite(await hw(eveC, ids.csClass, 'CS HW by global prof'))).toBe(true)
    expect(okWrite(await hw(eveC, ids.bioClass, 'Bio HW by global prof'))).toBe(true)
  })

  it('a non-admin professor can create a course + class (review Finding 1 — no self-ref regression)', async () => {
    // eve = GLOBAL professor, NOT an org admin. Course INSERT gates on coarse
    // staff; class INSERT on covering the parent course. No RETURNING (the app
    // inserts without it), so the SELECT policy's self-join is never hit.
    expect(okWrite(await eveC.from('cls_courses').insert({ org_id: orgA, name: 'RLS-EveCourse' }))).toBe(true)
    const { data: c } = await alice.from('cls_courses').select('id, scope_node_id').eq('org_id', orgA).eq('name', 'RLS-EveCourse').single()
    expect(okWrite(await eveC.from('cls_classes').insert({ org_id: orgA, course_id: c!.id, name: 'RLS-EveClass' }))).toBe(true)
    await alice.from('cls_courses').delete().eq('id', c!.id) // cascades class
    await alice.from('module_scope_nodes').delete().eq('id', c!.scope_node_id) // cascades child class node
  })

  it('a scoped student sees only their own class', async () => {
    // charlie = student@CS class → a class member of CS, not Bio.
    expect((await charlieC.from('cls_classes').select('id').eq('id', ids.csClass)).data?.length).toBe(1)
    expect((await charlieC.from('cls_classes').select('id').eq('id', ids.bioClass)).data?.length).toBe(0)
  })

  it('enrollment guard: a scoped professor enrolls in-scope, cannot mint a co-professor or reach another course', async () => {
    // bob (professor@CS course) enrolls dana as a student of the CS class.
    expect(okWrite(await grant(bobC, uid.dana, 'student', ids.csClassNode))).toBe(true)
    // …cannot mint another professor (co-instructor) — needs a Coordinator/admin.
    expect(errored(await grant(bobC, uid.dana, 'professor', ids.csClassNode))).toBe(true)
    // …cannot enroll into the Bio class (outside their scope).
    expect(errored(await grant(bobC, uid.dana, 'student', ids.bioClassNode))).toBe(true)
  })
})

describe('nail-salon scoped authority (slice 2 — 20260726010000)', () => {
  // Mirrors the classroom slice-2b block: a LOCATION entity tree replaces
  // course→class. alice is the salon org OWNER (bypasses the ladder via
  // is_org_admin), so she does all setup. Every assertion runs as the real
  // scoped user. sal_locations gains scope_node_id (each location is a root
  // node minted by a BEFORE-INSERT trigger); sal_can_manage_location /
  // sal_can_operate_location gate per-row writes/reads by scope coverage, and
  // a GLOBAL grant (scope_ref null) still covers every location unchanged.
  let salonOrg: string
  const uid: Record<string, string> = {}
  const ids: Record<string, string> = {}
  let charlieC: SupabaseClient // GLOBAL manager (non-admin) — proves global covers all

  const errored = (r: { error: unknown }) => r.error != null
  const okWrite = (r: { error: unknown }) => r.error == null
  // Manage-tier write probe. sal_services write is manager-only (no operate
  // policy) and location-scoped via sal_services_write_manage. approx_duration
  // is NOT NULL with no default, so it must be supplied. org_id is re-derived
  // from location_id by the scope-sync trigger; we pass the real one anyway.
  const svc = (c: SupabaseClient, locId: string | undefined, name: string) =>
    c.from('sal_services').insert({ org_id: salonOrg, location_id: locId, name, price: 10, approx_duration_minutes: 30 })
  const grant = (c: SupabaseClient, user: string | undefined, role: string, scope: string | null | undefined) =>
    c.from('module_roles').insert({ org_id: salonOrg, user_id: user, module_key: 'nail-salon', role, scope_ref: scope })

  beforeAll(async () => {
    charlieC = await signIn('charlie@demo.local')
    salonOrg = (await alice.from('orgs').select('id').eq('slug', 'demo-salon').single()).data!.id
    for (const e of ['bob', 'charlie', 'dana']) {
      uid[e] = await userIdOf(`${e}@demo.local`)
    }
    // bob is not a salon member (he's in demo-b); charlie/dana are seeded
    // salon members already. Add only bob, as alice (org owner).
    await alice.from('org_members').upsert({ org_id: salonOrg, user_id: uid.bob, role: 'member' })
    await acceptInviteAs('bob@demo.local', salonOrg) // slice 3: pending -> active

    // Two fresh locations (as alice, owner → bypass). The BEFORE-INSERT trigger
    // mints each location's root scope node; capture both ids + node ids.
    const mkLoc = async (name: string) =>
      (await alice.from('sal_locations').insert({ org_id: salonOrg, name }).select('id, scope_node_id').single()).data!
    const l1 = await mkLoc('RLS-Loc-1')
    const l2 = await mkLoc('RLS-Loc-2')
    ids.loc1 = l1.id as string
    ids.loc1Node = l1.scope_node_id as string
    ids.loc2 = l2.id as string
    ids.loc2Node = l2.scope_node_id as string

    // One expense per location, for the location-scoped READ assertion.
    const mkExp = async (locId: string, cat: string) =>
      (await alice.from('sal_expenses').insert({ org_id: salonOrg, location_id: locId, category: cat, amount: 5 }).select('id').single()).data!
    ids.exp1 = (await mkExp(ids.loc1, 'RLS-exp-1')).id as string
    ids.exp2 = (await mkExp(ids.loc2, 'RLS-exp-2')).id as string

    // Grants (as alice, org owner → bypasses the ladder guard).
    await alice.from('module_roles').insert([
      { org_id: salonOrg, user_id: uid.bob, module_key: 'nail-salon', role: 'manager', scope_ref: ids.loc1Node }, // scoped @ loc1
      { org_id: salonOrg, user_id: uid.charlie, module_key: 'nail-salon', role: 'manager', scope_ref: null }, // GLOBAL, non-admin
    ])
  })

  afterAll(async () => {
    // charlie's GLOBAL manager grant (scope null) is not node-cascaded — delete
    // it explicitly, leaving his seeded 'customer' grant (also scope null) intact.
    await alice.from('module_roles').delete().eq('org_id', salonOrg).eq('module_key', 'nail-salon').eq('user_id', uid.charlie).eq('role', 'manager').is('scope_ref', null)
    await alice.from('sal_locations').delete().in('id', [ids.loc1, ids.loc2]) // cascades services/expenses
    // Deleting the location nodes cascades every scoped grant pinned to them
    // (bob manager@loc1, dana cashier@loc1 — module_roles.scope_ref ON DELETE CASCADE).
    await alice.from('module_scope_nodes').delete().in('id', [ids.loc1Node, ids.loc2Node])
    await alice.from('org_members').delete().eq('org_id', salonOrg).eq('user_id', uid.bob)
  })

  it('a scoped manager acts only within its own location, not a sibling', async () => {
    // bob = manager@loc1 → manages loc1's manage-tier rows…
    expect(okWrite(await svc(bob, ids.loc1, 'RLS-svc-loc1'))).toBe(true)
    // …but NOT loc2 (different location subtree — cross-location isolation).
    expect(errored(await svc(bob, ids.loc2, 'RLS-svc-loc2 (should fail)'))).toBe(true)
    // Location-scoped read (sal_expenses): sees loc1's expense, not loc2's.
    expect((await bob.from('sal_expenses').select('id').eq('id', ids.exp1)).data?.length).toBe(1)
    expect((await bob.from('sal_expenses').select('id').eq('id', ids.exp2)).data?.length).toBe(0)
  })

  it('a GLOBAL manager (non-admin) manages every location — unchanged behavior', async () => {
    // charlie holds manager@global (scope null) and is NOT an org admin.
    expect(okWrite(await svc(charlieC, ids.loc1, 'RLS-svc-global-1'))).toBe(true)
    expect(okWrite(await svc(charlieC, ids.loc2, 'RLS-svc-global-2'))).toBe(true)
  })

  it('enrollment guard: a scoped manager grants in-scope operate staff, cannot mint a co-manager or reach a sibling', async () => {
    // bob (manager@loc1, rank 2) grants dana a cashier (rank 1) scoped to loc1:
    // branch A — strictly outranks + covers loc1. Insert without RETURNING.
    expect(okWrite(await grant(bob, uid.dana, 'cashier', ids.loc1Node))).toBe(true)
    // …cannot mint another manager at loc1 (branch A 2>2 false; branch B is
    // rank-3/Coordinator-tier only, and needs strict containment anyway).
    expect(errored(await grant(bob, uid.dana, 'manager', ids.loc1Node))).toBe(true)
    // …cannot grant anything at loc2 (scope not covered by a loc1 grant).
    expect(errored(await grant(bob, uid.dana, 'cashier', ids.loc2Node))).toBe(true)
  })
})

describe('speed-dating scoped authority (slice 2 — 20260726030000)', () => {
  // Mirrors the nail-salon slice-2 block: an EVENT entity tree replaces
  // location. alice is the demo-dating org OWNER (bypasses the ladder via
  // is_org_admin), so she does all setup; every assertion runs as the real
  // scoped user. sd_events gains scope_node_id (each event a root node minted by
  // a BEFORE-INSERT trigger); the PRECISE sd_can_organize_event /
  // sd_can_staff_event_of gate per-row writes/reads + the reveal RPC by scope
  // coverage of a SPECIFIC event, while a GLOBAL grant (scope_ref null) still
  // covers every event unchanged.
  let datingOrg: string
  const uid: Record<string, string> = {}
  const ids: Record<string, string> = {}
  let danaC: SupabaseClient // GLOBAL organizer (non-admin) — proves global covers all

  const errored = (r: { error: unknown }) => r.error != null
  const okWrite = (r: { error: unknown }) => r.error == null
  // Event-scoped write probe. sd_rounds is the simplest organize-write table (its
  // _write_organize policy gates on sd_can_organize_event(org_id, event_id)).
  // round_number is NOT NULL (check > 0) with no default, so it must be supplied;
  // org_id + event_id are re-derived from the round's event by the scope-sync
  // trigger, we pass the real ones anyway.
  const round = (c: SupabaseClient, eventId: string | undefined, n: number) =>
    c.from('sd_rounds').insert({ org_id: datingOrg, event_id: eventId, round_number: n })
  const grant = (c: SupabaseClient, user: string | undefined, role: string, scope: string | null | undefined) =>
    c.from('module_roles').insert({ org_id: datingOrg, user_id: user, module_key: 'speed-dating', role, scope_ref: scope })

  beforeAll(async () => {
    danaC = await signIn('dana@demo.local')
    datingOrg = (await alice.from('orgs').select('id').eq('slug', 'demo-dating').single()).data!.id
    for (const e of ['bob', 'dana', 'frank']) {
      uid[e] = await userIdOf(`${e}@demo.local`)
    }
    // dana/frank are seeded demo-dating members (participants); bob is not (he's
    // in demo-b). Add only bob, as alice (org owner).
    await alice.from('org_members').upsert({ org_id: datingOrg, user_id: uid.bob, role: 'member' })
    await acceptInviteAs('bob@demo.local', datingOrg) // slice 3: pending -> active

    // Two fresh events (as alice, owner → bypass). The BEFORE-INSERT trigger mints
    // each event's root scope node; capture both ids + node ids.
    const mkEvent = async (name: string) =>
      (await alice.from('sd_events').insert({ org_id: datingOrg, name, state: 'open' }).select('id, scope_node_id').single()).data!
    const e1 = await mkEvent('RLS-Event-1')
    const e2 = await mkEvent('RLS-Event-2')
    ids.event1 = e1.id as string
    ids.event1Node = e1.scope_node_id as string
    ids.event2 = e2.id as string
    ids.event2Node = e2.scope_node_id as string

    // One round per event, for the event-scoped READ assertion.
    const mkRound = async (eventId: string, n: number) =>
      (await alice.from('sd_rounds').insert({ org_id: datingOrg, event_id: eventId, round_number: n }).select('id').single()).data!
    ids.round1 = (await mkRound(ids.event1, 1)).id as string
    ids.round2 = (await mkRound(ids.event2, 1)).id as string

    // Grants (as alice, org owner → bypasses the ladder guard).
    await alice.from('module_roles').insert([
      { org_id: datingOrg, user_id: uid.bob, module_key: 'speed-dating', role: 'organizer', scope_ref: ids.event1Node }, // scoped @ event1
      { org_id: datingOrg, user_id: uid.dana, module_key: 'speed-dating', role: 'organizer', scope_ref: null }, // GLOBAL, non-admin
    ])
  })

  afterAll(async () => {
    // dana's GLOBAL organizer grant (scope null) is not node-cascaded — delete it
    // explicitly, leaving her seeded 'participant' grant (also scope null) intact.
    await alice.from('module_roles').delete().eq('org_id', datingOrg).eq('module_key', 'speed-dating').eq('user_id', uid.dana).eq('role', 'organizer').is('scope_ref', null)
    await alice.from('sd_events').delete().in('id', [ids.event1, ids.event2]) // cascades rounds/participants/etc.
    // Deleting the event nodes cascades every scoped grant pinned to them
    // (bob organizer@event1, frank host@event1 — module_roles.scope_ref ON DELETE CASCADE).
    await alice.from('module_scope_nodes').delete().in('id', [ids.event1Node, ids.event2Node])
    await alice.from('org_members').delete().eq('org_id', datingOrg).eq('user_id', uid.bob)
  })

  it('a scoped organizer runs only its own event, not a sibling', async () => {
    // bob = organizer@event1 → writes event1's organize-tier rows…
    expect(okWrite(await round(bob, ids.event1, 2))).toBe(true)
    // …but NOT event2 (different event subtree — cross-event isolation).
    expect(errored(await round(bob, ids.event2, 2))).toBe(true)
    // Event-scoped read (sd_rounds): sees event1's round, not event2's.
    expect((await bob.from('sd_rounds').select('id').eq('id', ids.round1)).data?.length).toBe(1)
    expect((await bob.from('sd_rounds').select('id').eq('id', ids.round2)).data?.length).toBe(0)
  })

  it('a GLOBAL organizer (non-admin) runs every event — unchanged behavior', async () => {
    // dana holds organizer@global (scope null) and is NOT an org admin.
    expect(okWrite(await round(danaC, ids.event1, 3))).toBe(true)
    expect(okWrite(await round(danaC, ids.event2, 3))).toBe(true)
  })

  it('the mutual-interest reveal is event-scoped (privacy-critical)', async () => {
    // bob = organizer@event1 → may reveal event1's matches (a count of 0 is fine)…
    expect(okWrite(await bob.rpc('sd_reveal_matches', { check_event_id: ids.event1 }))).toBe(true)
    // …but is REJECTED for event2 ('Only an organizer may reveal matches').
    expect(errored(await bob.rpc('sd_reveal_matches', { check_event_id: ids.event2 }))).toBe(true)
  })

  it('enrollment guard: a scoped organizer grants in-scope staff, cannot mint a co-organizer or reach a sibling', async () => {
    // bob (organizer@event1, rank 2) grants frank a host (rank 1) scoped to event1:
    // branch A — strictly outranks + covers event1. Insert without RETURNING.
    expect(okWrite(await grant(bob, uid.frank, 'host', ids.event1Node))).toBe(true)
    // …cannot mint another organizer at event1 (branch A 2>2 false; branch B is
    // rank-3/Coordinator-tier only, and needs strict containment anyway).
    expect(errored(await grant(bob, uid.frank, 'organizer', ids.event1Node))).toBe(true)
    // …cannot grant anything at event2 (scope not covered by an event1 grant).
    expect(errored(await grant(bob, uid.frank, 'host', ids.event2Node))).toBe(true)
  })

  it("contact-share population (module 6 remaining item 3) writes through the organizer's REAL RLS policy, never a participant's", async () => {
    // The app's populateContactShare (modules/speed-dating/ui/actions.ts)
    // relies on sd_matches_write_organize (the "for all" organize-write
    // policy, 20260709050000:751-757) already covering UPDATE for
    // sd_can_organize — this proves that reliance is sound, and that no
    // participant write path exists to bypass it, purely via RLS.
    //
    // DELIBERATELY charlie/eve, not dana/frank: THIS describe block's own
    // beforeAll grants dana a GLOBAL organizer role (scope_ref null, "proves
    // global covers all"), and the enrollment-guard test above grants frank
    // a host@event1 seat — either would make the negative assertion below
    // pass for the wrong reason (a real organizer/staff grant, not RLS
    // refusing an ordinary participant). charlie/eve are demo-dating
    // participants (seed.ts) untouched by any other test in this block.
    const charlieC = await signIn('charlie@demo.local')
    const eveC = await signIn('eve@demo.local')
    const charlieId = (await charlieC.auth.getUser()).data.user!.id
    const eveId = (await eveC.auth.getUser()).data.user!.id

    const { data: charlieSeat, error: charlieRegErr } = await charlieC
      .from('sd_participants')
      .insert({ org_id: datingOrg, event_id: ids.event1, user_id: charlieId })
      .select('id')
      .single()
    expect(charlieRegErr).toBeNull()
    const { data: eveSeat, error: eveRegErr } = await eveC
      .from('sd_participants')
      .insert({ org_id: datingOrg, event_id: ids.event1, user_id: eveId })
      .select('id')
      .single()
    expect(eveRegErr).toBeNull()

    // Since 20261017020000 a participant may only mark someone they were
    // PAIRED with — so the organizer (alice) pairs them in round 1 first.
    const pairIns = await alice
      .from('sd_pairings')
      .insert({ org_id: datingOrg, event_id: ids.event1, round_id: ids.round1, participant_a_id: charlieSeat!.id, participant_b_id: eveSeat!.id })
    expect(pairIns.error).toBeNull()

    // Reciprocal interest — the AFTER trigger (sd_interest_mutual) upserts an
    // unrevealed sd_matches row.
    expect(
      okWrite(
        await charlieC
          .from('sd_interest')
          .insert({ org_id: datingOrg, event_id: ids.event1, rater_participant_id: charlieSeat!.id, target_participant_id: eveSeat!.id, verdict: 'interested' }),
      ),
    ).toBe(true)
    expect(
      okWrite(
        await eveC
          .from('sd_interest')
          .insert({ org_id: datingOrg, event_id: ids.event1, rater_participant_id: eveSeat!.id, target_participant_id: charlieSeat!.id, verdict: 'interested' }),
      ),
    ).toBe(true)

    // Non-emptiness control (docs/03 vacuity rule): prove the trigger really
    // created a row before testing anything about writing to it.
    const { data: matchRow } = await bob
      .from('sd_matches')
      .select('id, contact_shared')
      .eq('event_id', ids.event1)
      .or(`participant_a_id.eq.${charlieSeat!.id},participant_a_id.eq.${eveSeat!.id}`)
      .limit(1)
      .maybeSingle()
    expect(matchRow).not.toBeNull()

    expect(okWrite(await bob.rpc('sd_reveal_matches', { check_event_id: ids.event1 }))).toBe(true)

    const contact = {
      [charlieId]: { displayName: 'Charlie C', email: 'charlie@demo.local' },
      [eveId]: { displayName: 'Eve E', email: 'eve@demo.local' },
    }
    // bob = organizer@event1 → the write the app relies on succeeds.
    expect(okWrite(await bob.from('sd_matches').update({ contact_shared: contact }).eq('id', matchRow!.id))).toBe(true)

    // A match PARTY (plain participant, no staff/organizer grant anywhere)
    // has no write policy at all, so an UPDATE from charlie matches zero
    // rows under RLS rather than erroring — the vacuity rule means "no
    // error" proves nothing; assert the value is UNCHANGED.
    await charlieC.from('sd_matches').update({ contact_shared: {} }).eq('id', matchRow!.id)
    const { data: afterCharlie } = await bob.from('sd_matches').select('contact_shared').eq('id', matchRow!.id).single()
    expect(afterCharlie!.contact_shared).toEqual(contact)

    // And a match party CAN read the populated value once revealed (the
    // ordinary sd_matches_select policy, unchanged by this work).
    const { data: seenByCharlie } = await charlieC.from('sd_matches').select('contact_shared').eq('id', matchRow!.id).single()
    expect((seenByCharlie!.contact_shared as Record<string, { email: string | null }>)[eveId]?.email).toBe('eve@demo.local')
  })
})

// ---------------------------------------------------------------------------
// ACL hardening (20260728010000) — the `anon` role.
//
// WHY THIS BLOCK EXISTS: every other test in this file signs in first, so until
// now the suite had never once exercised the `anon` (not-logged-in) role.
//
// READ THIS BEFORE TRUSTING IT: these tests run against LOCAL, and local was never
// the vulnerable side. Local `anon` has only ever held `Dxtm` (TRUNCATE/REFERENCES/
// TRIGGER/MAINTAIN — no DML), and 20260722010000's `revoke ... from public` did
// close the oracle locally. So every assertion here would have been GREEN on local
// throughout the entire window prod sat open. **This block does NOT close the
// 2026-07-22 class of gap and must not be treated as if it does** — only
// `scripts/verify-acl-hardening.ts` run against PROD can, because the divergence
// lives in prod's ALTER DEFAULT PRIVILEGES, which local does not have.
//
// What this block IS good for: locking the invariant in place going forward. It
// fails loudly if a future migration re-grants anon something on local, or if the
// public no-login surface regresses. That is a ratchet, not a proof about prod.
//
// These run over PostgREST with the anon key and NO sign-in — the same surface a
// stranger on the internet reaches. Two distinct things are asserted:
//   * the SEMANTIC invariant (a stranger obtains and changes nothing), which held
//     before this migration too, via RLS; and
//   * the MECHANISM (a stranger is now refused at the privilege layer, before RL
//     is consulted), which is what this migration actually changed. Asserting
//     only the first would pass whether or not the migration worked.
describe('acl hardening: the anon role (20260728010000)', () => {
  // A client with the anon key and no session -> Postgres role `anon`.
  const anonClient = () => createClient(url, anonKey, { auth: { persistSession: false } })

  // One representative table per module + the platform core tables. Each carries a
  // column that REALLY EXISTS on it, because a filter/payload naming a non-existent
  // column makes PostgREST fail with PGRST204/42703 before the request ever reaches
  // the privilege check — which would make the write assertions below untestable.
  // (Four of these have no `id` column at all: profiles, org_members, org_modules,
  // syn_published_weeks.)
  const TABLES: { name: string; key: string }[] = [
    { name: 'profiles', key: 'user_id' },
    { name: 'orgs', key: 'id' },
    { name: 'org_members', key: 'org_id' },
    { name: 'org_modules', key: 'org_id' },
    { name: 'module_roles', key: 'org_id' },
    { name: 'module_scope_nodes', key: 'id' },
    { name: 'job_requests', key: 'id' },
    { name: 'cls_classes', key: 'id' },
    { name: 'cls_submissions', key: 'id' },
    { name: 'mm_questions', key: 'id' },
    { name: 'sal_appointments', key: 'id' },
    { name: 'sd_events', key: 'id' },
    { name: 'vm_conversations', key: 'id' },
    { name: 'syn_published_weeks', key: 'org_id' },
    { name: 'smp_projects', key: 'id' },
  ]

  // A TABLE-privilege denial and an RLS `WITH CHECK` violation are BOTH SQLSTATE
  // 42501, so the code alone cannot tell them apart on a write — and conflating
  // them is exactly the false confidence this block is supposed to rule out. The
  // message disambiguates: "permission denied for table X" (privilege) vs "new row
  // violates row-level security policy" (RLS). Require the former and exclude the
  // latter, so an RLS-only refusal can never make these tests green.
  const isPrivilegeDenied = (error: { code?: string; message?: string } | null) => {
    if (!error) return false
    const msg = error.message ?? ''
    return (
      error.code === '42501' &&
      /permission denied for (table|relation|function|view)/i.test(msg) &&
      !/row-level security/i.test(msg)
    )
  }

  it('a stranger can read no rows from any table (semantic invariant)', async () => {
    const anon = anonClient()
    for (const { name } of TABLES) {
      const { data, error } = await anon.from(name).select('*').limit(1)
      // Either refused outright, or allowed through but yielding nothing.
      const leaked = !error && Array.isArray(data) && data.length > 0
      expect(leaked, `anon read rows from ${name}`).toBe(false)
    }
  })

  it('a stranger is refused at the PRIVILEGE layer, not merely filtered by RLS', async () => {
    const anon = anonClient()
    for (const { name } of TABLES) {
      const { error } = await anon.from(name).select('*').limit(1)
      // On a SELECT this distinction is unambiguous: RLS filters silently and
      // returns 200/[], so a 42501 here can only be the table privilege.
      expect(isPrivilegeDenied(error), `${name}: expected permission-denied, got ${JSON.stringify(error)}`).toBe(true)
    }
  })

  it('a stranger cannot insert, update or delete anywhere', async () => {
    const anon = anonClient()
    // Deliberately assert the PRIVILEGE denial rather than merely "an error".
    // A bare {id} insert would also fail on a not-null/constraint violation even
    // WITH permission, and an UPDATE/DELETE matching no rows succeeds with no
    // error at all — so a truthiness check here would pass vacuously and give
    // false confidence that the revoke worked.
    const beef = '00000000-0000-4000-8000-00000000beef'
    for (const { name, key } of TABLES) {
      // The payload key is computed per table, so it can't be checked against the
      // generated row types — cast it. The VALUE of the payload is irrelevant here:
      // a table-privilege denial is raised before the row is ever validated.
      const payload = { [key]: beef } as never
      const ins = await anon.from(name).insert(payload)
      expect(isPrivilegeDenied(ins.error), `${name}: anon insert not privilege-denied (${JSON.stringify(ins.error)})`).toBe(true)

      const upd = await anon.from(name).update(payload).eq(key, beef)
      expect(isPrivilegeDenied(upd.error), `${name}: anon update not privilege-denied (${JSON.stringify(upd.error)})`).toBe(true)

      const del = await anon.from(name).delete().eq(key, beef)
      expect(isPrivilegeDenied(del.error), `${name}: anon delete not privilege-denied (${JSON.stringify(del.error)})`).toBe(true)
    }
  })

  it('a stranger cannot call platform authority functions', async () => {
    const anon = anonClient()
    // Authority predicates and privileged RPCs alike must be closed to anon.
    const closed: [string, Record<string, unknown>][] = [
      ['is_org_member', { check_org_id: '00000000-0000-4000-8000-00000000beef' }],
      ['is_org_admin', { check_org_id: '00000000-0000-4000-8000-00000000beef' }],
      ['is_superadmin', {}],
      ['has_module_role', { check_org_id: '00000000-0000-4000-8000-00000000beef', check_module_key: 'classroom', check_role: 'lecturer' }],
      ['org_my_pending_invites', {}],
      ['org_accept_invite', { check_org_id: '00000000-0000-4000-8000-00000000beef' }],
      ['module_scope_covers', { ancestor: '00000000-0000-4000-8000-00000000beef', descendant: '00000000-0000-4000-8000-00000000beef' }],
    ]
    for (const [fn, args] of closed) {
      const { error } = await anon.rpc(fn, args)
      expect(isPrivilegeDenied(error), `${fn}: expected permission-denied, got ${JSON.stringify(error)}`).toBe(true)
    }
  })

  it('the public no-login schedule surface still works for a stranger', async () => {
    const anon = anonClient()
    // This is the ENTIRE intended anon surface — two read-only definer functions.
    const { data: index, error: e1 } = await anon.rpc('syn_public_weeks', { p_org_slug: 'demo-shul' })
    expect(e1, `syn_public_weeks failed for anon: ${e1?.message}`).toBeNull()
    expect(Array.isArray(index?.weeks)).toBe(true)
    expect(index.weeks.length).toBeGreaterThan(0)

    const { data: week, error: e2 } = await anon.rpc('syn_public_week', {
      p_org_slug: 'demo-shul',
      p_week_start: index.weeks[0],
    })
    expect(e2, `syn_public_week failed for anon: ${e2?.message}`).toBeNull()
    expect(week?.org?.name).toBeTruthy()
  })

  it('an unpublished org exposes nothing through the public surface', async () => {
    const anon = anonClient()
    // Same function, an org with no published weeks -> null, not a leak.
    const { data, error } = await anon.rpc('syn_public_weeks', { p_org_slug: 'demo-a' })
    expect(error).toBeNull()
    expect(data).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// User-model slice 5 — VIEW-AS (docs/15 §8 + §8.1). 20260731010000.
//
// Three things need proving, and only one of them is about the new table.
//
// 1. THE COMPLETENESS CHECK IS REAL (§8.1 point 11). The TypeScript mapped type
//    in packages/platform/src/view-as.ts fails `pnpm typecheck` on an
//    undeclared rank-differential pair — but it is only as trustworthy as the
//    TS rank table it is keyed on, and the AUTHORITATIVE rank lives in SQL's
//    module_position_rank(). A SQL-only rank remap — exactly the "one-line
//    migration with no backfill" the amendment was written to catch — would
//    NOT fail that type. The parity test below is what closes that gap; the
//    mapped type alone does not deliver the amendment's guarantee.
//
// 2. THE PERSONAL / EXCLUDED SPLIT IS HONEST (§8.1 point 1). "Personal layer"
//    means RLS-UNREADABLE to higher positions, never merely UI-hidden, and a
//    personal marking on a staff-readable table is a spec violation. So the
//    split is asserted in BOTH directions: every `personal` entry must be
//    unreadable by a position holding a mode-2 edge in, and every `excluded`
//    entry must be readable by it — proving the author was not quietly calling
//    an ambiently-readable table "personal" to dodge the rule.
//
// 3. THE SESSION LOG IS A FLOOR, NOT A RECORD. The guard trigger enforces
//    strict rank + scope coverage independently of the TypeScript edge table,
//    so a bug in the app layer cannot mint an impersonation session.
// ---------------------------------------------------------------------------
describe('view-as: the rank-differential completeness check (slice 5)', () => {
  it('every declared TS rank matches SQL module_position_rank() — the check keys on SQL, not on itself', async () => {
    for (const mod of moduleRegistry) {
      for (const [role, tsRank] of Object.entries(mod.viewAs.positions)) {
        const { data, error } = await alice.rpc('module_position_rank', {
          module_key: mod.key,
          role,
        })
        expect(error, `${mod.key}/${role}: ${JSON.stringify(error)}`).toBeNull()
        expect(data, `${mod.key}/${role}: TS says ${tsRank}, SQL says ${data}`).toBe(tsRank)
      }
    }
  })

  it('every module declares a position for exactly its manifest roles', () => {
    for (const mod of moduleRegistry) {
      expect(Object.keys(mod.viewAs.positions).sort(), `${mod.key}`).toEqual([...mod.roles].sort())
    }
  })

  it('every module passes the runtime completeness check (the backstop behind the mapped type)', () => {
    const problems = moduleRegistry.flatMap((m) => viewAsCompleteness(m.key, m.viewAs))
    expect(problems.map((p) => `${p.moduleKey}: ${p.problem}`)).toEqual([])
  })

  it('equal-rank pairs carry no entry at all — GA and student stay peers for free', () => {
    const cls = getModule('classroom')!.viewAs
    expect(cls.positions.ga).toBe(cls.positions.student)
    expect(cls.edges.ga).toBeUndefined()
    expect(cls.edges.student).toBeUndefined()
  })

  it('SQL module_view_as_edge() agrees with the TypeScript edge map for EVERY ordered pair', async () => {
    // The second gate (docs/03 #17). The manifest is the authoritative
    // declaration, but `authenticated` can reach view_as_sessions through
    // PostgREST directly, so the database mirrors the ON pairs and the guard
    // enforces them. These two copies must never drift — including on pairs
    // that are OFF, where a stray SQL `true` would silently unban an edge the
    // manifest forbids.
    for (const mod of moduleRegistry) {
      const positions = Object.keys(mod.viewAs.positions)
      for (const a of positions) {
        for (const b of positions) {
          const ts = mod.viewAs.edges[a]?.[b]?.mode2 === true
          const { data, error } = await alice.rpc('module_view_as_edge', {
            module_key: mod.key,
            from_role: a,
            to_role: b,
          })
          expect(error, `${mod.key} ${a}->${b}: ${JSON.stringify(error)}`).toBeNull()
          expect(data, `${mod.key} ${a}->${b}: TS mode2=${ts}, SQL=${data}`).toBe(ts)
        }
      }
    }
  })

  it('every registered module has a populated declaration — no module can opt out of the check', () => {
    for (const mod of moduleRegistry) {
      expect(mod.viewAs, `${mod.key} has no viewAs declaration`).toBeDefined()
      expect(Object.keys(mod.viewAs.positions).length, `${mod.key} declares no positions`).toBeGreaterThan(0)
    }
  })

  it('speed-dating end-user ban is MODE 2 only — mode 1 is available, per §8.1 points 7 and 8', () => {
    // CHANGED 2026-09-20 (dated founder decision). This test previously
    // asserted mode1 === false as well, matching a declaration that cited
    // §8.1 point 7 as its authority. That was a misreading of point 7, which
    // bans IMPERSONATION of an end user and ends with "Mode 1 stays available
    // everywhere"; point 8 then describes this exact case. Mode 2 stays
    // banned forever — viewing AS a named participant would put a third
    // party's one-sided secret on a staff screen.
    const sd = getModule('speed-dating')!.viewAs
    for (const a of ['admin', 'organizer', 'host']) {
      const edge = sd.edges[a]?.participant
      expect(edge, `${a} -> participant must be declared`).toBeDefined()
      expect(edge!.mode1, `${a} -> participant mode 1 is the voluntary blindfold; it must stay ON`).toBe(true)
      expect(edge!.mode2, `${a} -> participant mode 2 is banned permanently (§8.1 point 7)`).toBe(false)
    }
  })

  it('the participant surface masks every table it cannot narrow by user id, and never renders one unmasked', () => {
    // The safety property of the whole feature, asserted structurally rather
    // than trusted to review: on an END-USER surface every rendered table must
    // be narrowed to the caller SOMEHOW — by a direct user column
    // (subjectColumn) or by a self-mask. A table with neither is "not
    // per-person, unfiltered in both modes", which on this surface would
    // render every row the CALLER can read — for an admin, the entire interest
    // graph on a screen labelled "as a participant".
    //
    // The two exceptions are named explicitly rather than pattern-matched, so
    // adding a third requires touching this list and saying why.
    const sd = getModule('speed-dating')!.viewAs
    const surface = sd.surfaces.participant
    expect(surface, 'speed-dating declares no participant surface').toBeDefined()

    // NON-VACUITY, and this test needed it as much as anything it guards
    // (added 2026-09-22 by auditing this suite's own new tests): the loop
    // below asserts nothing at all if `role` is empty or the tables get
    // renamed, so it would go green while the surface rendered nothing — or
    // worse, while a masked table quietly lost its mask. Naming the three
    // tables that MUST carry a mask makes their disappearance a failure
    // rather than a silent pass.
    const MUST_BE_MASKED = ['sd_interest', 'sd_matches', 'sd_pairings']
    expect(surface!.role.length, 'the participant surface renders no tables at all').toBeGreaterThan(0)
    for (const table of MUST_BE_MASKED) {
      const spec = surface!.role.find((t) => t.table === table)
      expect(spec, `${table} is no longer on the participant surface — it carried a self-mask`).toBeDefined()
      expect(
        spec!.selfMaskColumn,
        `${table} lost its selfMaskColumn — it identifies a person by SEAT id, so without the ` +
          `mask it renders every row the CALLER can read, which for an admin is everyone's`,
      ).toBeTruthy()
    }

    const CLASS_WIDE = new Set(['sd_events', 'sd_rounds'])
    for (const t of surface!.role) {
      if (CLASS_WIDE.has(t.table)) {
        expect(t.subjectColumn, `${t.table} is declared class-wide, so it must not claim a subject`).toBeNull()
        expect(t.selfMaskColumn, `${t.table} is declared class-wide, so it must not claim a mask`).toBeUndefined()
        continue
      }
      const narrowed = Boolean(t.subjectColumn) || Boolean(t.selfMaskColumn)
      expect(
        narrowed,
        `${t.table} is on an end-user surface with neither subjectColumn nor selfMaskColumn — it ` +
          `would render every row the CALLER can read, which for an admin is everyone's`,
      ).toBe(true)
    }
  })
})

describe('view-as: the personal / excluded split is honest (slice 5)', () => {
  // Fixtures for the unreadable-by-position check. A clean seed has zero
  // cls_review_assignments and zero cls_survey_answers, so without these the
  // "a GA cannot read this" assertions would pass because the tables are
  // EMPTY, not because RLS hides them — which is exactly the vacuity the
  // control inside that test exists to refuse. (Discovered the honest way:
  // the control failed the first time it ran on a fresh database. An earlier
  // manual row count had been contaminated by e2e leftovers.)
  const fixture: { assignmentId?: string; surveyId?: string } = {}

  beforeAll(async () => {
    const orgId = (await alice.from('orgs').select('id').eq('slug', 'demo-a').single()).data!.id
    const sub = (
      await alice.from('cls_submissions').select('id, class_id, homework_id, student_id').limit(2)
    ).data!
    const target = sub[0]!
    const reviewer = sub[1]?.student_id ?? target.student_id

    // ORDER-INDEPENDENT ON PURPOSE (hardened 2026-08-05). All this fixture owes
    // the tests below is that cls_review_assignments is NOT EMPTY, so the
    // "a GA cannot read it" assertion is not vacuous. It used to insist on
    // inserting its own row, which made the whole describe fail with a duplicate
    // key whenever the e2e suite had run first without a reset — the classroom
    // grading-workflow test creates a peer-review assignment for the same
    // (homework, reviewer, submission) triple. That reads as a broken security
    // test when it is only a stale-state collision (the trap CLAUDE.md's
    // gotchas list records). So: insert if we can, otherwise adopt whatever row
    // is already there and leave it alone in afterAll.
    const asg = await alice
      .from('cls_review_assignments')
      .insert({
        org_id: orgId,
        class_id: target.class_id,
        homework_id: target.homework_id,
        submission_id: target.id,
        reviewer_id: reviewer,
      })
      .select('id')
      .single()
    if (asg.error) {
      if (!/duplicate key/i.test(asg.error.message)) {
        throw new Error(`view-as fixture (review assignment): ${asg.error.message}`)
      }
      const existing = await alice.from('cls_review_assignments').select('id').limit(1)
      if ((existing.data ?? []).length === 0) {
        throw new Error(
          'view-as fixture: the review-assignment insert reported a duplicate but no row is ' +
            'readable — the non-emptiness control below would be vacuous',
        )
      }
      // Deliberately NOT recorded in `fixture`, so afterAll does not delete a
      // row this run did not create.
    } else {
      fixture.assignmentId = asg.data.id as string
    }

    const svy = await alice
      .from('cls_surveys')
      .insert({ org_id: orgId, class_id: target.class_id, question: 'View-as fixture survey?' })
      .select('id')
      .single()
    if (svy.error) throw new Error(`view-as fixture (survey): ${svy.error.message}`)
    fixture.surveyId = svy.data.id as string

    // The answer must be written BY its owner — cls_survey_answers is own-row.
    const charlie = await signIn('charlie@demo.local')
    const ans = await charlie
      .from('cls_survey_answers')
      .insert({
        org_id: orgId,
        class_id: target.class_id,
        survey_id: fixture.surveyId,
        user_id: (await charlie.auth.getUser()).data.user!.id,
        answer: 'fixture',
      })
    if (ans.error) throw new Error(`view-as fixture (survey answer): ${ans.error.message}`)
  })

  afterAll(async () => {
    if (fixture.assignmentId) {
      await alice.from('cls_review_assignments').delete().eq('id', fixture.assignmentId)
    }
    // Deleting the survey cascades its answers.
    if (fixture.surveyId) await alice.from('cls_surveys').delete().eq('id', fixture.surveyId)
  })

  // Alice is the seeded GLOBAL professor in demo-a, i.e. the position holding a
  // mode-2 edge into both ga and student.
  it('every table marked PERSONAL really is unreadable by the position that can view-as into it', async () => {
    for (const mod of moduleRegistry) {
      for (const targets of Object.values(mod.viewAs.edges)) {
        for (const [target, edge] of Object.entries(targets)) {
          if (!edge.mode2) continue
          for (const p of mod.viewAs.surfaces[target]?.personal ?? []) {
            const { data, error } = await alice.from(p.table).select('*').limit(1)
            const readable = !error && (data ?? []).length > 0
            expect(
              readable,
              `${mod.key}: ${p.table} is marked personal for ${target} but the viewer reads rows from it`,
            ).toBe(false)
          }
        }
      }
    }
  })

  it('every table marked EXCLUDED really IS ambiently readable — so it was right not to call it personal', async () => {
    // Loops EVERY surface of every module with edges on, not just `student`.
    // The 2026-07-31 review found the first version hardcoded `student` and so
    // skipped `ga` — which was exactly where a misclassification was sitting.
    for (const mod of moduleRegistry) {
      for (const [position, surface] of Object.entries(mod.viewAs.surfaces)) {
        for (const e of surface.excluded) {
          const { error } = await alice.from(e.table).select('*').limit(1)
          expect(
            error,
            `${mod.key}/${position}: ${e.table} is marked excluded (a product decision over ` +
              `data the viewer reads anyway) but the viewer cannot read it — it belongs in ` +
              `personal or unreadableByPosition`,
          ).toBeNull()
        }
      }
    }
    // Classroom declares NO personal layer, and that emptiness is the finding —
    // the module has no sd_notes analogue, so nothing here is RLS-hidden upward.
    expect(getModule('classroom')!.viewAs.surfaces.student!.personal).toEqual([])
    expect(getModule('classroom')!.viewAs.surfaces.ga!.personal).toEqual([])
  })

  it('every table marked UNREADABLE-BY-POSITION really is unreadable by someone holding that position', async () => {
    // The third claim, about the third reader: not "the viewer cannot see it"
    // (personal) and not "the viewer can but we decline to render it"
    // (excluded), but "this POSITION has no read path at all". Asserted as the
    // real position-holder, so the label cannot drift away from the policies.
    // Gabe is the seeded GA and Charlie the seeded student in demo-a.
    const holder: Record<string, SupabaseClient> = {
      ga: await signIn('gabe@demo.local'),
      student: await signIn('charlie@demo.local'),
    }
    let checked = 0
    for (const [position, surface] of Object.entries(getModule('classroom')!.viewAs.surfaces)) {
      const client = holder[position]
      if (!client) continue
      for (const u of surface.unreadableByPosition ?? []) {
        // Control first: a privileged reader must see rows, otherwise "the
        // position sees nothing" would be true merely because the table is
        // empty and the assertion below would prove nothing.
        const { data: seeded } = await alice.from(u.table).select('*').limit(1)
        expect(
          (seeded ?? []).length,
          `${u.table} has no seeded rows, so the unreadability check below is vacuous`,
        ).toBeGreaterThan(0)

        const { data, error } = await client.from(u.table).select('*').limit(1)
        const readable = !error && (data ?? []).length > 0
        expect(readable, `${position} can read ${u.table}, declared unreadable to them`).toBe(false)
        checked++
      }
    }
    // Guard against the whole assertion quietly becoming a no-op.
    expect(checked, 'no unreadableByPosition entries were actually checked').toBeGreaterThan(0)
  })

  it('positive control: a genuinely personal table (sd_notes) is unreadable by staff, so the assertion is not vacuous', async () => {
    // sd_notes is author-only with no staff arm anywhere (20260709050000) — the
    // shape a real personal-layer entry must have. Alice is the seeded
    // speed-dating organizer in demo-dating and authors no notes there.
    const { data, error } = await alice.from('sd_notes').select('*').limit(1)
    expect(error).toBeNull()
    expect((data ?? []).length).toBe(0)
  })

  it('the declared surfaces are fully readable by the professor — no gap for view-as to bridge (point 1)', async () => {
    // The keystone stated as a positive: if a declared surface table were NOT
    // readable by the caller, the tab would be a widening mechanism waiting to
    // happen. Every declared table must answer without a privilege/policy error.
    const decl = getModule('classroom')!.viewAs
    for (const position of ['student', 'ga'] as const) {
      for (const t of decl.surfaces[position]!.role) {
        // EMBEDS INCLUDED, since 2026-08-06. They were not, and that mattered
        // the moment cls_review_comments moved from a role table to an embed
        // under cls_submissions (review finding 1): a table reachable only
        // through an embed would otherwise have dropped out of the keystone
        // check entirely, and this is the assertion that proves there is no gap
        // for view-as to bridge. Built the same way renderSurface builds it.
        const embeds = (t.embed ?? []).map((e) => `${e.alias}:${e.table}(${e.columns.join(',')})`)
        const select = [...t.columns, ...embeds].join(', ')
        const { error } = await alice.from(t.table).select(select).limit(1)
        expect(error, `${position}/${t.table}: ${JSON.stringify(error)}`).toBeNull()
      }
    }
  })
})

describe('view-as: nail-salon surfaces (module 5 review, 2026-08-04)', () => {
  // The salon's own surface security review (§8.1 point 9). Four things need
  // proving here that the generic per-module tests structurally cannot:
  //
  //  1. THE KEYSTONE AS A REAL MANAGER. alice OWNS demo-salon, so every read of
  //     hers short-circuits through is_org_admin and proves nothing about the
  //     manager POSITION. bob gets a global, non-admin manager grant instead.
  //  2. THE unreadableByPosition CLAIMS, AS THE REAL CASHIER AND WORKER. When
  //     this block was written, a clean seed had ZERO rows in ALL SIX tables
  //     involved (bills, bill items, earnings, promotions, expenses, shopping
  //     list), so every one of these "cannot read" assertions would have passed
  //     on an empty universe — docs/03's vacuity rule. The seed gained a paid
  //     visit and the bookkeeping rows later the same day, so the tables are no
  //     longer empty; the fixtures below are KEPT anyway, deliberately, so these
  //     assertions never depend on the seed continuing to carry them. The
  //     non-emptiness control inside the test is what actually enforces it either
  //     way, and it is scoped to demo-salon.
  //  3. THE WORKER NARROWINGS ARE REAL, not just declared: the worker surface
  //     rests on "dana sees only her own appointments / her own time off / only
  //     the customers she is booked with". Each gets a second row belonging to
  //     someone else, so the narrowing is demonstrated rather than asserted.
  //  4. THE mode-1-only PAIRS ARE REFUSED BY THE DATABASE. The five staff pairs
  //     have mode 1 on and mode 2 off for three of them; the app not offering a
  //     picker is not a gate (docs/03 #18), so the guard must refuse a forged
  //     session insert on manager -> cashier while allowing manager -> worker.
  let salonOrg: string
  let bobMgr: SupabaseClient // GLOBAL manager, plain member — no is_org_admin bypass
  let eveCashier: SupabaseClient
  let danaWorker: SupabaseClient
  const uid: Record<string, string> = {}
  const fx: Record<string, string> = {}

  const salon = () => getModule('nail-salon')!.viewAs

  beforeAll(async () => {
    eveCashier = await signIn('eve@demo.local')
    danaWorker = await signIn('dana@demo.local')
    bobMgr = await signIn('bob@demo.local')
    salonOrg = (await alice.from('orgs').select('id').eq('slug', 'demo-salon').single()).data!.id

    for (const e of ['bob', 'eve', 'dana', 'charlie']) {
      uid[e] = await userIdOf(`${e}@demo.local`)
    }

    // bob is not a salon member (he lives in demo-b). Invite + ACCEPT — since
    // slice 3 an unaccepted invite leaves him `pending`, which satisfies no
    // membership predicate and would make his reads below fail for a reason
    // that has nothing to do with the manager position.
    await alice.from('org_members').upsert({ org_id: salonOrg, user_id: uid.bob, role: 'member' })
    await acceptInviteAs('bob@demo.local', salonOrg)
    const g = await alice
      .from('module_roles')
      .insert({ org_id: salonOrg, user_id: uid.bob, module_key: 'nail-salon', role: 'manager', scope_ref: null })
    if (g.error) throw new Error(`salon view-as fixture (bob manager grant): ${g.error.message}`)

    // The seeded location, service and customer (Downtown / Manicure / Charlie).
    const loc = (
      await alice.from('sal_locations').select('id').eq('org_id', salonOrg).order('created_at').limit(1).single()
    ).data!
    fx.loc = loc.id as string
    fx.service = (
      await alice.from('sal_services').select('id').eq('location_id', fx.loc).order('sort').limit(1).single()
    ).data!.id as string
    fx.customer = (
      await alice.from('sal_customers').select('id').eq('location_id', fx.loc).eq('user_id', uid.charlie).single()
    ).data!.id as string

    // A SECOND customer at the location, with no appointment with dana. This is
    // the control behind the worker surface's `excluded` entry for
    // sal_customers: the claim "rendering it unfiltered would be falsely
    // permissive" is only checkable if a customer dana must NOT see exists.
    const cust2 = await alice
      .from('sal_customers')
      .insert({ org_id: salonOrg, location_id: fx.loc, full_name: 'View-as fixture walk-in' })
      .select('id')
      .single()
    if (cust2.error) throw new Error(`salon view-as fixture (2nd customer): ${cust2.error.message}`)
    fx.otherCustomer = cust2.data.id as string

    // A SECOND worker profile (bob) with its own time-off row — the control
    // behind "a worker reads only their own time off", which the surface renders
    // as an embed under the profile.
    const wp = await alice
      .from('sal_worker_profiles')
      .insert({ org_id: salonOrg, location_id: fx.loc, user_id: uid.bob, display_name: 'View-as fixture worker' })
      .select('id')
      .single()
    if (wp.error) throw new Error(`salon view-as fixture (2nd worker profile): ${wp.error.message}`)
    fx.otherProfile = wp.data.id as string
    const to = await alice.from('sal_worker_time_off').insert({
      org_id: salonOrg,
      location_id: fx.loc,
      worker_profile_id: fx.otherProfile,
      starts_at: new Date(Date.now() + 6 * 864e5).toISOString(),
      ends_at: new Date(Date.now() + 6 * 864e5 + 36e5).toISOString(),
      reason: 'view-as fixture',
    })
    if (to.error) throw new Error(`salon view-as fixture (2nd time off): ${to.error.message}`)

    // An appointment with NO worker assigned, so it never joins dana's chair
    // view even if a failed run leaves it behind — and so it doubles as the
    // control for "dana sees only her own appointments".
    const start = new Date(Date.now() + 5 * 864e5)
    const appt = await alice
      .from('sal_appointments')
      .insert({
        org_id: salonOrg,
        location_id: fx.loc,
        customer_id: fx.otherCustomer,
        service_id: fx.service,
        worker_id: null,
        scheduled_start: start.toISOString(),
        scheduled_end: new Date(start.getTime() + 30 * 60000).toISOString(),
      })
      .select('id')
      .single()
    if (appt.error) throw new Error(`salon view-as fixture (appointment): ${appt.error.message}`)
    fx.appt = appt.data.id as string

    // The money chain: bill -> line item -> an earnings row. All three are empty
    // on a clean seed, and all three are declared unreadable to the worker (the
    // ledger to the cashier as well).
    const bill = await alice
      .from('sal_bills')
      .insert({ org_id: salonOrg, location_id: fx.loc, appointment_id: fx.appt, subtotal: 40, total: 40 })
      .select('id')
      .single()
    if (bill.error) throw new Error(`salon view-as fixture (bill): ${bill.error.message}`)
    fx.bill = bill.data.id as string

    const item = await alice.from('sal_bill_items').insert({
      org_id: salonOrg,
      location_id: fx.loc,
      bill_id: fx.bill,
      service_id: fx.service,
      description: 'View-as fixture line',
      quantity: 1,
      unit_price: 40,
      line_total: 40,
    })
    if (item.error) throw new Error(`salon view-as fixture (bill item): ${item.error.message}`)

    // Inserted directly rather than by paying the bill: sal_feed_earnings is
    // covered elsewhere, and an explicit row is easier to clean up (bill_id is
    // ON DELETE SET NULL, so the ledger outlives its bill by design).
    const earn = await alice
      .from('sal_earnings_ledger')
      .insert({
        org_id: salonOrg,
        location_id: fx.loc,
        appointment_id: fx.appt,
        bill_id: fx.bill,
        kind: 'sale',
        amount: 40,
      })
      .select('id')
      .single()
    if (earn.error) throw new Error(`salon view-as fixture (earnings): ${earn.error.message}`)
    fx.earning = earn.data.id as string

    const promo = await alice
      .from('sal_promotions')
      .insert({
        org_id: salonOrg,
        location_id: fx.loc,
        name: 'View-as fixture promo',
        kind: 'visit_count',
        threshold: 5,
        discount_type: 'percent',
        discount_value: 10,
      })
      .select('id')
      .single()
    if (promo.error) throw new Error(`salon view-as fixture (promotion): ${promo.error.message}`)
    fx.promo = promo.data.id as string

    const exp = await alice
      .from('sal_expenses')
      .insert({ org_id: salonOrg, location_id: fx.loc, category: 'view-as fixture', amount: 7 })
      .select('id')
      .single()
    if (exp.error) throw new Error(`salon view-as fixture (expense): ${exp.error.message}`)
    fx.expense = exp.data.id as string

    const shop = await alice
      .from('sal_shopping_list')
      .insert({ org_id: salonOrg, location_id: fx.loc, item: 'View-as fixture cotton pads' })
      .select('id')
      .single()
    if (shop.error) throw new Error(`salon view-as fixture (shopping item): ${shop.error.message}`)
    fx.shopping = shop.data.id as string
  })

  afterAll(async () => {
    // Ledger first: bill_id/appointment_id are ON DELETE SET NULL, so it would
    // otherwise survive its parents and pollute later runs.
    if (fx.earning) await alice.from('sal_earnings_ledger').delete().eq('id', fx.earning)
    if (fx.appt) await alice.from('sal_appointments').delete().eq('id', fx.appt) // cascades bill -> items
    if (fx.promo) await alice.from('sal_promotions').delete().eq('id', fx.promo)
    if (fx.expense) await alice.from('sal_expenses').delete().eq('id', fx.expense)
    if (fx.shopping) await alice.from('sal_shopping_list').delete().eq('id', fx.shopping)
    if (fx.otherProfile) await alice.from('sal_worker_profiles').delete().eq('id', fx.otherProfile) // cascades time off
    if (fx.otherCustomer) await alice.from('sal_customers').delete().eq('id', fx.otherCustomer)
    await alice
      .from('module_roles')
      .delete()
      .eq('org_id', salonOrg)
      .eq('module_key', 'nail-salon')
      .eq('user_id', uid.bob)
      .eq('role', 'manager')
      .is('scope_ref', null)
    await alice.from('org_members').delete().eq('org_id', salonOrg).eq('user_id', uid.bob)
  })

  it('every declared salon surface column and embed path RESOLVES (not a readability claim)', async () => {
    // Deliberately narrow, and titled for what it proves: a select that RLS
    // empties returns `data: []` with `error: null`, so this asserts only that
    // the allow-list names real columns and every `embed` alias/FK path resolves.
    // That is worth its own test — it is the only place a typo in an embed is
    // caught before an operator sees a red section — but it is NOT the keystone.
    // The keystone is the next test.
    let checked = 0
    for (const [position, surface] of Object.entries(salon().surfaces)) {
      for (const t of surface.role) {
        const embeds = (t.embed ?? []).map((e) => `${e.alias}:${e.table}(${e.columns.join(',')})`)
        const select = [...t.columns, ...embeds].join(', ')
        const { error } = await bobMgr.from(t.table).select(select).limit(1)
        expect(error, `${position}/${t.table}: ${JSON.stringify(error)}`).toBeNull()
        checked++
      }
    }
    expect(checked, 'no salon surface tables were checked').toBeGreaterThan(20)
  })

  it('the keystone: wherever a surface table HAS rows, a real manager actually reads them', async () => {
    // §8.1 point 1 as a positive with a real control, and as the POSITION rather
    // than as an org admin (alice owns demo-salon, so her reads short-circuit
    // through is_org_admin and would prove nothing — docs/03 #18, last bullet).
    //
    // The control is alice: for every declared surface table she can see a row
    // in, bob-the-manager must see one too. Tables that are empty even for her
    // are SKIPPED rather than silently counted as passes, and the number
    // actually compared is asserted, so this cannot decay into a no-op the way a
    // bare error-is-null check does.
    let compared = 0
    const empty: string[] = []
    for (const [position, surface] of Object.entries(salon().surfaces)) {
      for (const t of surface.role) {
        const ctl = await alice.from(t.table).select('id').eq('org_id', salonOrg).limit(1)
        expect(ctl.error, `control read of ${t.table}: ${JSON.stringify(ctl.error)}`).toBeNull()
        if ((ctl.data ?? []).length === 0) {
          empty.push(`${position}/${t.table}`)
          continue
        }
        const mgr = await bobMgr.from(t.table).select('id').eq('org_id', salonOrg).limit(1)
        expect(mgr.error, `${position}/${t.table} as manager: ${JSON.stringify(mgr.error)}`).toBeNull()
        expect(
          (mgr.data ?? []).length,
          `${position}/${t.table}: the org owner reads rows but the MANAGER POSITION reads none — ` +
            `a gap in the ladder's RLS, which is never something view-as may bridge (§8.1 point 1)`,
        ).toBeGreaterThan(0)
        compared++
      }
    }
    // 11 + 10 + 4 = 25 declared sections; the fixtures give every salon table at
    // least one row, so nothing should land in `empty`. Asserted as a floor plus
    // an explicit report, so a table quietly emptying out is visible rather than
    // being absorbed as a skip.
    expect(compared, `only ${compared} sections had rows to compare; empty: ${empty.join(', ')}`).toBe(25)
  })

  it('every table marked UNREADABLE-BY-POSITION on a salon surface really is, with a non-emptiness control', async () => {
    const holder: Record<string, SupabaseClient> = { cashier: eveCashier, worker: danaWorker }
    let checked = 0
    let declared = 0
    for (const [position, surface] of Object.entries(salon().surfaces)) {
      declared += (surface.unreadableByPosition ?? []).length
      const client = holder[position]
      if (!client) continue
      for (const u of surface.unreadableByPosition ?? []) {
        // Control FIRST, and SCOPED TO THE SALON ORG: without a row in the org
        // whose cashier/worker is then asserted blind, "sees nothing" is true of
        // an empty table and the assertion proves nothing. alice belongs to
        // several orgs, so an unscoped control could be satisfied by a row the
        // salon staffer was never anywhere near.
        const { data: seeded } = await alice.from(u.table).select('id').eq('org_id', salonOrg).limit(1)
        expect(
          (seeded ?? []).length,
          `${u.table} has no rows in demo-salon, so the check below is vacuous — fix the fixture`,
        ).toBeGreaterThan(0)

        const { data, error } = await client.from(u.table).select('*').limit(1)
        // An ERROR must not be mistaken for "RLS hid the rows". Every one of these
        // tables is granted to `authenticated`, so the honest outcome is an empty
        // result; if the query errored, the assertion below would pass for the
        // wrong reason — a typo'd table name would "prove" unreadability.
        expect(error, `salon ${position} reading ${u.table} errored instead of returning nothing`).toBeNull()
        expect((data ?? []).length, `salon ${position} can read ${u.table}, declared unreadable to them`).toBe(0)
        checked++
      }
    }
    // Every declared entry belongs to cashier or worker, so a mismatch means a
    // position gained entries with no holder to check them as.
    expect(checked, 'salon unreadableByPosition entries were not all checked').toBe(declared)
    expect(checked, 'the salon claims fewer unreadable tables than the review found').toBeGreaterThanOrEqual(7)
  })

  it('a cashier cannot read one single revenue row — the fact the cashier tab exists to state', async () => {
    // Called out on its own because it is the module's clearest asymmetric
    // read: the whole operate tier writes expenses but only manage-tier reads
    // takings. Both halves asserted, so neither can rot into a half-truth.
    const { data: mgrSees } = await bobMgr.from('sal_earnings_ledger').select('id, amount')
    expect((mgrSees ?? []).length, 'the manager control read no earnings rows').toBeGreaterThan(0)

    const { data: eveEarnings } = await eveCashier.from('sal_earnings_ledger').select('id')
    expect((eveEarnings ?? []).length).toBe(0)

    // …while the same cashier DOES read the expense side, which is why expenses
    // are on her surface and the ledger is not.
    const { data: eveExpenses } = await eveCashier.from('sal_expenses').select('id')
    expect((eveExpenses ?? []).length, 'a cashier should read expenses (operate tier)').toBeGreaterThan(0)
  })

  it('the worker surface narrowings are real: own appointments, own time off, only booked customers', async () => {
    // Appointments: the seeded one is dana's; the fixture one has no worker.
    const { data: allAppts } = await bobMgr.from('sal_appointments').select('id, worker_id')
    expect((allAppts ?? []).length, 'control: the manager sees more than one appointment').toBeGreaterThan(1)
    const { data: danaAppts } = await danaWorker.from('sal_appointments').select('id, worker_id')
    expect((danaAppts ?? []).length).toBeGreaterThan(0)
    expect(
      (danaAppts ?? []).every((a) => a.worker_id === uid.dana),
      'a worker read an appointment that is not assigned to her',
    ).toBe(true)
    expect((danaAppts ?? []).some((a) => a.id === fx.appt), 'the unassigned fixture appointment leaked').toBe(false)

    // Time off: hers is seeded, the fixture added another worker's.
    const { data: allOff } = await bobMgr.from('sal_worker_time_off').select('id, worker_profile_id')
    expect((allOff ?? []).length, 'control: the manager sees more than one time-off row').toBeGreaterThan(1)
    const { data: danaOff } = await danaWorker.from('sal_worker_time_off').select('id, worker_profile_id')
    expect((danaOff ?? []).length).toBeGreaterThan(0)
    expect(
      (danaOff ?? []).every((r) => r.worker_profile_id !== fx.otherProfile),
      "a worker read another worker's time off",
    ).toBe(true)

    // Customers: she is booked with Charlie and not with the fixture walk-in.
    // This is the control behind declaring sal_customers `excluded` on her
    // surface rather than rendering it unfiltered.
    const { data: danaCust } = await danaWorker.from('sal_customers').select('id')
    expect((danaCust ?? []).some((c) => c.id === fx.customer), 'a worker lost her own chair customer').toBe(true)
    expect(
      (danaCust ?? []).some((c) => c.id === fx.otherCustomer),
      'a worker read a customer she has no appointment with — the falsely-permissive case',
    ).toBe(false)

    // And the wider read the surface's caveat admits to, asserted so the caveat
    // cannot quietly become false: worker profiles ARE org-member readable.
    const { data: profiles } = await danaWorker.from('sal_worker_profiles').select('id')
    expect(
      (profiles ?? []).some((p) => p.id === fx.otherProfile),
      "the worker surface caveat claims a worker reads colleagues' profiles; they did not",
    ).toBe(true)
  })

  it('mode 2 is refused by the DATABASE for the mode-1-only pairs, and allowed for manager -> worker', async () => {
    // `string | undefined` because noUncheckedIndexedAccess types every lookup
    // in the uid map that way; an undefined target would fail the guard's
    // grant-existence check anyway, which is the correct outcome.
    const start = (target: string | undefined, role: string) =>
      bobMgr
        .from('view_as_sessions')
        .insert({
          org_id: salonOrg,
          module_key: 'nail-salon',
          actor_user_id: uid.bob,
          target_user_id: target,
          target_role: role,
          target_scope_ref: null,
        })
        .select('id, actor_user_id')
        .single()

    // manager -> worker: mode 2 ON, and bob's global grant covers dana's.
    const ok = await start(uid.dana, 'worker')
    expect(ok.error, `manager -> worker should be allowed: ${JSON.stringify(ok.error)}`).toBeNull()
    expect(ok.data!.actor_user_id).toBe(uid.bob)

    // manager -> cashier: mode 1 only. The UI never offers a picker, but the UI
    // is not a gate — the guard must refuse the raw insert.
    const refused = await start(uid.eve, 'cashier')
    expect(refused.error, 'manager -> cashier is mode-1-only and must be refused').not.toBeNull()
    expect(refused.error!.message).toMatch(/declares an edge/)
  })

  it('the nine pairs answer exactly as the review decided — including every customer pair OFF', async () => {
    const decl = salon()
    const on1 = (a: string, b: string) => decl.edges[a]?.[b]?.mode1 === true
    const on2 = (a: string, b: string) => decl.edges[a]?.[b]?.mode2 === true

    // Five staff pairs: mode 1 on all, mode 2 only into worker (the one position
    // whose RLS narrows per person rather than per location).
    for (const [a, b] of [
      ['admin', 'manager'],
      ['admin', 'cashier'],
      ['admin', 'worker'],
      ['manager', 'cashier'],
      ['manager', 'worker'],
    ] as const) {
      expect(on1(a, b), `${a} -> ${b} mode 1`).toBe(true)
      expect(on2(a, b), `${a} -> ${b} mode 2`).toBe(b === 'worker')
    }

    // All four customer pairs off, in both modes.
    for (const a of ['admin', 'manager', 'cashier', 'worker'] as const) {
      const edge = decl.edges[a]?.customer
      expect(edge, `${a} -> customer must be declared`).toBeDefined()
      expect(edge!.mode1, `${a} -> customer mode 1`).toBe(false)
      expect(edge!.mode2, `${a} -> customer mode 2`).toBe(false)
    }

    // Tabs follow from the edges, so assert the strip a real caller would see —
    // with the empty cases, which is where an accidental edge would show up.
    expect(viewAsTabsFor(decl, ['admin']).map((t) => t.position)).toEqual(['manager', 'cashier', 'worker'])
    expect(viewAsTabsFor(decl, ['manager']).map((t) => t.position)).toEqual(['cashier', 'worker'])
    expect(viewAsTabsFor(decl, ['cashier'])).toEqual([])
    expect(viewAsTabsFor(decl, ['worker'])).toEqual([])
    expect(viewAsTabsFor(decl, ['customer'])).toEqual([])
  })

  it('salon declares no personal layer, and that emptiness is the finding', async () => {
    // §8.1 point 1: `personal` means RLS-unreadable to the viewer. Nail-salon has
    // no sd_notes analogue — a manager reads every salon table inside the
    // locations they govern — so marking anything personal here would be the
    // spec violation point 1 names. Asserted rather than commented, because a
    // future migration adding a genuinely private table should make this fail
    // and force a conscious classification.
    for (const [position, surface] of Object.entries(salon().surfaces)) {
      expect(surface.personal, `salon/${position} declares a personal layer`).toEqual([])
    }
  })
})

describe('view-as session log: append-only, and a floor under the edge table (slice 5)', () => {
  let orgA: string
  let charlieV: SupabaseClient
  let gabeV: SupabaseClient
  const uid = {} as Record<string, string> & { alice: string; charlie: string; dana: string; gabe: string }
  const errored = (r: { error: unknown }) => r.error != null

  const session = (c: SupabaseClient, target: string, role: string, scope: string | null) =>
    c
      .from('view_as_sessions')
      .insert({
        org_id: orgA,
        module_key: 'classroom',
        actor_user_id: uid.alice,
        target_user_id: target,
        target_role: role,
        target_scope_ref: scope,
      })
      .select('id, actor_user_id, expires_at')
      .single()

  beforeAll(async () => {
    charlieV = await signIn('charlie@demo.local')
    gabeV = await signIn('gabe@demo.local')
    orgA = (await alice.from('orgs').select('id').eq('slug', 'demo-a').single()).data!.id
    for (const e of ['alice', 'charlie', 'dana', 'gabe']) {
      uid[e] = await userIdOf(`${e}@demo.local`)
    }
  })

  it('a professor may open a session on a student grant; identity and expiry are server-stamped', async () => {
    // Charlie is the seeded student, SCOPED to the Statistics 101 class node.
    const { data: grant } = await alice
      .from('module_roles')
      .select('scope_ref')
      .eq('org_id', orgA)
      .eq('module_key', 'classroom')
      .eq('user_id', uid.charlie)
      .eq('role', 'student')
      .single()
    const { data, error } = await session(alice, uid.charlie, 'student', grant!.scope_ref as string | null)
    expect(error, JSON.stringify(error)).toBeNull()
    expect(data!.actor_user_id).toBe(uid.alice)
    expect(new Date(data!.expires_at as string).getTime()).toBeGreaterThan(Date.now())
  })

  it('the actor column is the real caller even when the client forges it', async () => {
    const { data, error } = await charlieV
      .from('view_as_sessions')
      .insert({
        org_id: orgA,
        module_key: 'classroom',
        actor_user_id: uid.alice, // forged
        target_user_id: uid.dana,
        target_role: 'student',
        target_scope_ref: null,
      })
      .select('id')
      .single()
    // Charlie is a student: rewritten to himself, then refused for not
    // outranking. The forgery never survives to a stored row.
    expect(error, JSON.stringify(data)).not.toBeNull()
  })

  it('EQUAL RANK is refused in the database: a GA cannot open a session on a student', async () => {
    // The peers rule (docs/15 §5) enforced independently of the TypeScript
    // edge table — ga and student are both rank 1.
    expect(errored(await session(gabeV, uid.charlie, 'student', null))).toBe(true)
  })

  it('upward and self targets are refused', async () => {
    expect(errored(await session(charlieV, uid.alice, 'professor', null))).toBe(true)
    expect(errored(await session(alice, uid.alice, 'professor', null))).toBe(true)
  })

  it('a target grant that does not exist is refused (point 4: the target is a real grant triple)', async () => {
    expect(errored(await session(alice, uid.dana, 'ga', null))).toBe(true)
  })

  it('the log is append-only — no UPDATE, no DELETE, by anyone', async () => {
    const { data: mine } = await alice.from('view_as_sessions').select('id').limit(1).single()
    expect(errored(await alice.from('view_as_sessions').update({ target_role: 'ga' }).eq('id', mine!.id))).toBe(true)
    expect(errored(await alice.from('view_as_sessions').delete().eq('id', mine!.id))).toBe(true)
  })

  it('a session is visible to its actor and to org admins, not to the wider org', async () => {
    const { data: charlieSees } = await charlieV.from('view_as_sessions').select('id')
    expect(charlieSees ?? []).toEqual([])
    const { data: aliceSees } = await alice.from('view_as_sessions').select('id')
    expect((aliceSees ?? []).length).toBeGreaterThan(0)
  })

  it('a stranger reaches the session log at neither the privilege nor the row layer', async () => {
    const anon = createClient(url, anonKey, { auth: { persistSession: false } })
    const read = await anon.from('view_as_sessions').select('*').limit(1)
    expect(read.error?.code, JSON.stringify(read.error)).toBe('42501')
    const write = await anon.from('view_as_sessions').insert({
      org_id: orgA,
      module_key: 'classroom',
      actor_user_id: uid.alice,
      target_user_id: uid.charlie,
      target_role: 'student',
    })
    expect(write.error?.code, JSON.stringify(write.error)).toBe('42501')
  })
})

// ---------------------------------------------------------------------------
// Data browser (docs/13, docs/03 #19)
// ---------------------------------------------------------------------------
describe('data browser: the neverReadable claim is TRUE, not just declared', () => {
  // WHY THIS IS IN THE CI SUITE AND NOT ONLY IN scripts/verify-data-browser.mts.
  // `neverReadable` is rendered to an operator as a statement of fact — "rows
  // about this person exist here and NOBODY, including you, may read them".
  // Nothing else checks that the statement is true: the coverage test only
  // checks the entry is well-formed, and the probe script is not run by CI. A
  // migration that added `or public.is_superadmin()` to sd_notes_all_own would
  // leave every automated check green while the UI kept asserting the opposite.
  //
  // This mirrors what view-as already does for `unreadableByPosition` above —
  // the same claim shape deserves the same enforcement.

  // Each neverReadable table needs a recipe that creates a REAL row as whoever
  // is allowed to, so the "nobody can read it" assertion is never satisfied by
  // an empty table (docs/03 #18's non-emptiness control). A declared table with
  // no recipe FAILS rather than being skipped: an unprovable claim on screen is
  // exactly what this test exists to prevent.
  type Fixture = { rowId: string; author: SupabaseClient; cleanup: () => Promise<void> }
  const recipes: Record<string, () => Promise<Fixture>> = {
    sd_notes: async () => {
      const organizer = await signIn('alice@demo.local')
      const author = await signIn('charlie@demo.local')
      const subject = await signIn('dana@demo.local')
      const authorId = (await author.auth.getUser()).data.user!.id
      const subjectId = (await subject.auth.getUser()).data.user!.id
      const org = (await organizer.from('orgs').select('id').eq('slug', 'demo-dating').single()).data!

      const ev = await organizer
        .from('sd_events')
        .insert({ org_id: org.id, name: 'neverReadable fixture', scheduled_at: new Date(Date.now() + 864e5).toISOString() })
        .select('id')
        .single()
      if (ev.error) throw new Error(`fixture event: ${ev.error.message}`)

      const parts = await organizer
        .from('sd_participants')
        .insert([
          { org_id: org.id, event_id: ev.data.id, user_id: authorId },
          { org_id: org.id, event_id: ev.data.id, user_id: subjectId },
        ])
        .select('id')
      if (parts.error) throw new Error(`fixture participants: ${parts.error.message}`)

      // Since 20261017020000 a participant may only note someone they were
      // PAIRED with, so the organizer pairs the two seats in a round first.
      const rnd = await organizer
        .from('sd_rounds')
        .insert({ org_id: org.id, event_id: ev.data.id, round_number: 1 })
        .select('id')
        .single()
      if (rnd.error) throw new Error(`fixture round: ${rnd.error.message}`)
      const pr = await organizer.from('sd_pairings').insert({
        org_id: org.id, event_id: ev.data.id, round_id: rnd.data.id,
        participant_a_id: parts.data[0]!.id, participant_b_id: parts.data[1]!.id,
      })
      if (pr.error) throw new Error(`fixture pairing: ${pr.error.message}`)

      const note = await author
        .from('sd_notes')
        .insert({
          org_id: org.id,
          event_id: ev.data.id,
          author_user_id: authorId,
          about_user_id: subjectId,
          body: 'neverReadable fixture',
        })
        .select('id')
        .single()
      if (note.error) throw new Error(`fixture note: ${note.error.message}`)

      return {
        rowId: note.data.id,
        author,
        cleanup: async () => {
          await author.from('sd_notes').delete().eq('id', note.data.id)
          for (const p of parts.data ?? []) await organizer.from('sd_participants').delete().eq('id', p.id)
          await organizer.from('sd_events').delete().eq('id', ev.data.id)
        },
      }
    },
  }

  it('every neverReadable table really is unreadable — by staff and by the superadmin', async () => {
    const superadmin = await signIn('owner@demo.local')
    const organizer = await signIn('alice@demo.local')

    // The superadmin precondition is itself asserted: if owner@demo.local were
    // not a superadmin locally, "the superadmin cannot read it" would pass for
    // the wrong reason entirely.
    const ownerId = (await superadmin.auth.getUser()).data.user!.id
    const { data: prof } = await superadmin
      .from('user_private')
      .select('is_superadmin')
      .eq('user_id', ownerId)
      .single()
    expect(prof?.is_superadmin, 'owner@demo.local must be the local superadmin for this test to mean anything').toBe(true)

    const entries = Object.entries(dataBrowserDeclarations).flatMap(([key, decl]) =>
      decl.neverReadable.map((u) => ({ moduleKey: key, table: u.table })),
    )
    expect(entries.length, 'no neverReadable entries were checked').toBeGreaterThan(0)

    for (const entry of entries) {
      const recipe = recipes[entry.table]
      expect(
        recipe,
        `${entry.moduleKey} declares ${entry.table} neverReadable but no fixture recipe proves it — ` +
          `add one to rls.test.ts rather than shipping an unprovable claim to the UI`,
      ).toBeDefined()

      const fixture = await recipe!()
      try {
        // CONTROL: the row exists and someone can read it.
        const { data: byAuthor } = await fixture.author.from(entry.table).select('id').eq('id', fixture.rowId)
        expect((byAuthor ?? []).length, `${entry.table}: the fixture row is not readable by its own author`).toBe(1)

        for (const [who, client] of [
          ['module staff', organizer],
          ['the platform superadmin', superadmin],
        ] as [string, SupabaseClient][]) {
          const { data } = await client.from(entry.table).select('id').eq('id', fixture.rowId)
          expect(
            (data ?? []).length,
            `${entry.table} is declared readable by nobody, but ${who} can read it`,
          ).toBe(0)
        }
      } finally {
        await fixture.cleanup()
      }
    }
  })
})

// ---------------------------------------------------------------------------
// The Owner Console view-as (docs/13; built 2026-08-06). These are the
// adversarial review's findings turned into tests — the beat that turns "we
// reasoned about it" into "CI will notice".
//
// Deliberately here and not only in scripts/verify-console-view-as.mts:
// `scripts/*.mts` are NOT run by CI, and docs/03 #19's own lesson is that
// anything stated as fact to an operator belongs somewhere CI runs.
// ---------------------------------------------------------------------------
describe('Owner Console view-as (2026-08-06)', () => {
  // The console path, as the source scan sees it. Adding a file to this surface
  // means adding it here — the list IS the claim.
  const CONSOLE_PATH = [
    'apps/web/lib/console-view-as.ts',
    'apps/web/lib/view-as.ts',
    'apps/web/app/(app)/console/view-as/page.tsx',
    'apps/web/components/view-as/section-table.tsx',
    'apps/web/components/view-as/off-surface.tsx',
    // (apps/web/components/view-as/page.tsx — the in-module table view — was retired
    // 2026-11-26 with the staff real screen, docs/13 "STAFF VIEW AS".)
    // Added 2026-08-07 with the lookup log. It is on the console path and it
    // WRITES, which is new for this surface — so the "no definer, no
    // service-role" invariant now has to cover a write path too, not only reads.
    // The log's own integrity does not depend on the app (a guard trigger
    // server-stamps the actor), but the console's gate-is-only-a-UI-gate
    // argument does, and that argument is what this scan protects.
    'apps/web/lib/superadmin-log.ts',
    // Added 2026-08-09 with the engagement page (docs/17 §8b item 7). Missing
    // this addition is silent — the page still works, it is just never
    // source-scanned for the two bans that make the UI gate sound.
    'apps/web/lib/engagement.ts',
    'apps/web/app/(app)/console/engagement/page.tsx',
    // Added 2026-09-17 with the email slice (docs/22 §3 R3). Both gained a
    // SECURITY DEFINER read — `superadmin_user_emails` — because addresses left
    // `profiles` and there is no longer an RLS route to another user's. Adding
    // them here is the point: a definer on a superadmin surface is exactly what
    // this scan exists to reason about, so the two files that now carry one
    // must be inside the scan rather than beside it.
    'apps/web/lib/data-browser.ts',
    'apps/web/app/(app)/console/page.tsx',
  ]
  const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const sourceOf = (f: string) => readFileSync(resolvePath(repoRoot, f), 'utf8')
  /** Comments stripped, so a rule's own explanation cannot trip it. */
  const codeOf = (f: string) =>
    sourceOf(f)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')

  const dbUrl = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

  // THE ALLOW-LIST. Every SECURITY DEFINER this surface may call, and the
  // reason each is allowed. Adding a name here is a deliberate act; the test
  // below then proves the function actually carries its own authority check,
  // read from `pg_proc`, so an entry cannot be justified by a comment.
  const CONSOLE_DEFINERS: Record<string, string> = {
    superadmin_user_emails:
      'docs/22 §3 R3 — addresses left `profiles` for `auth.users`, which NO api role can read at ' +
      'row or column level, so there is no RLS route to another user\'s address for the console to use.',
  }

  it('every .rpc() on the console view-as path carries its OWN is_superadmin check', async () => {
    // THE INVARIANT THAT MAKES THE UI GATE SOUND, restated precisely. Until the
    // email slice this was enforced by BANNING `.rpc()` outright: every query
    // the surface issued was one the superadmin could already issue against
    // PostgREST as themselves, so `requireSuperadmin()` granted nothing and
    // bypassing it took nothing away. One SECURITY DEFINER read and the app gate
    // silently becomes the only thing between a user and data RLS would have
    // refused — which docs/03 #18 forbids outright.
    //
    // WHY THE BAN COULD NOT SURVIVE, and why this is not a relaxation. Deleting
    // `profiles.email` removes the RLS route to another user's address ON
    // PURPOSE: `authenticated` holds no privilege on `auth.users` at row OR
    // column level and no policy can grant one (docs/22 §2.2). So the console
    // must go through a definer — there is nothing else left. The invariant
    // docs/03 #18 actually protects is *the app gate must not be the only
    // gate*, and the old ban was a PROXY for it, not the thing itself.
    //
    // THE PROXY IS REPLACED BY THE MECHANISM. Each permitted definer must carry
    // `is_superadmin()` INSIDE ITS OWN BODY, checked against `pg_proc` rather
    // than trusted from a comment — so a non-superadmin who bypasses
    // `requireSuperadmin()` entirely still gets nothing, and the app gate
    // remains a convenience exactly as before. That is a STRONGER statement
    // than "no .rpc() appears in these files", because it is about what the
    // database does rather than about what the source looks like.
    let scanned = 0
    const called = new Set<string>()
    for (const f of CONSOLE_PATH) {
      const code = codeOf(f)
      for (const m of code.matchAll(/\.rpc\s*\(\s*'([a-z0-9_]+)'/g)) called.add(m[1]!)
      // A bare `.rpc(` with a non-literal name would dodge the capture above,
      // so the total count must reconcile with what was actually captured.
      const totalRpcCalls = (code.match(/\.rpc\s*\(/g) ?? []).length
      const literalCalls = (code.match(/\.rpc\s*\(\s*'[a-z0-9_]+'/g) ?? []).length
      expect(totalRpcCalls, `${f} calls .rpc() with a non-literal function name`).toBe(literalCalls)
      expect(/service_role|SERVICE_ROLE/.test(code), `${f} names a service-role key`).toBe(false)
      scanned++
    }

    // Nothing off the allow-list.
    for (const fn of called) {
      expect(
        Object.keys(CONSOLE_DEFINERS),
        `${fn} is called on the console path but is not on CONSOLE_DEFINERS — ` +
          'add it with a reason, and make sure it checks is_superadmin() itself',
      ).toContain(fn)
    }

    // And the allow-list must not rot: an entry for a function nobody calls any
    // more is a standing permission for a future author to pick up.
    for (const fn of Object.keys(CONSOLE_DEFINERS)) {
      expect(Array.from(called), `CONSOLE_DEFINERS lists ${fn} but nothing calls it`).toContain(fn)
    }

    // THE MECHANISM CHECK, against the live catalog.
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      for (const fn of called) {
        const rows = await sql`
          select p.prosecdef, p.prosrc from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = ${fn}`
        expect(rows.length, `${fn} does not exist in public`).toBe(1)
        expect(rows[0]!.prosecdef, `${fn} is not SECURITY DEFINER`).toBe(true)
        expect(
          /is_superadmin\s*\(/.test(rows[0]!.prosrc as string),
          `${fn} is called from the console path but does not check is_superadmin() in its own body — ` +
            'the app gate would be the only thing standing in front of it (docs/03 #18)',
        ).toBe(true)
      }

      // CONTROL (docs/03 vacuity rule): the assertion above must be capable of
      // FAILING. `is_org_member` is a real SECURITY DEFINER in the same schema
      // that deliberately does NOT check is_superadmin — if the predicate
      // matched it too, every check above would be meaningless.
      const control = await sql`
        select p.prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'is_org_member'`
      expect(control.length, 'the control function is missing — this test cannot prove itself').toBe(1)
      expect(
        /is_superadmin\s*\(/.test(control[0]!.prosrc as string),
        'is_org_member matched the is_superadmin predicate — the checks above prove nothing',
      ).toBe(false)
    } finally {
      await sql.end()
    }

    // The vacuity guards: a renamed file, or a scan whose comment-stripping ate
    // the whole file, would otherwise pass by checking nothing at all.
    expect(scanned, 'the source scan checked no files').toBe(CONSOLE_PATH.length)
    expect(codeOf('apps/web/lib/console-view-as.ts').length, 'the scanned source is empty').toBeGreaterThan(500)
    // And the surface really does still call at least one definer, so the
    // catalog block above is not skipped silently.
    expect(called.size, 'no .rpc() was found at all — the catalog checks ran on nothing').toBeGreaterThan(0)
  })

  it('the superadmin render authority has exactly ONE mint, next to the check it attests to', () => {
    // Review finding 2: `{ kind: 'platform-superadmin' }` used to be a bare
    // structurally-typed literal, so any future action or script could type it
    // and call renderSurface() having checked nothing. It now carries a
    // `SuperadminGate` token whose only source is the `as SuperadminGate` cast
    // directly under the is_superadmin check. TypeScript enforces this at every
    // call site; this test guards the one place a cast could multiply.
    const platform = sourceOf('apps/web/lib/platform.ts')
    const mints = platform.match(/as SuperadminGate/g) ?? []
    expect(
      mints.length,
      'SuperadminGate is minted more than once — the gate is only as good as its single source',
    ).toBe(1)
    expect(/is_superadmin/.test(platform), 'the mint is not in the file that runs the check').toBe(true)

    // And no file on the path may construct the authority as a BARE literal —
    // `kind` immediately followed by the closing brace, with no gate property.
    // (TypeScript already refuses; this catches the version of the mistake that
    // reaches for a cast to get around the refusal.) A trailing comma is the
    // CORRECT shape, since the gate comes after it — matching on `[},]` here
    // would flag the one legitimate call site, which it did on first run.
    for (const f of CONSOLE_PATH) {
      const bare = codeOf(f).match(/kind:\s*'platform-superadmin'\s*\}/g) ?? []
      expect(bare.length, `${f} builds the superadmin authority without a gate token`).toBe(0)
    }
    // CONTROL: the pattern the assertion is written against really does occur,
    // so a rename of the `kind` field cannot make this pass by matching nothing.
    const page = codeOf('apps/web/app/(app)/console/view-as/page.tsx')
    expect(
      /kind:\s*'platform-superadmin'/.test(page),
      'the console page no longer builds a platform-superadmin authority at all — this test is vacuous',
    ).toBe(true)
  })

  it('no RLS policy anywhere consults org_modules — enablement is a routing gate, not a reach gate', async () => {
    // Review finding 4's load-bearing premise, and the reason the console may
    // render a DISABLED module at all: disabling changes what `requireOrgModule`
    // routes, never what a policy returns. Machine-checked because the founder's
    // decision (render + badge) rests on it, and a future policy keying on
    // entitlement would silently make the badge's wording wrong — it tells the
    // operator the rows are unaffected.
    const sql = postgres(dbUrl)
    try {
      const rows = await sql<{ tablename: string; policyname: string }[]>`
        select tablename, policyname
        from pg_policies
        where schemaname = 'public'
          and (coalesce(qual, '') like '%org_modules%' or coalesce(with_check, '') like '%org_modules%')
      `
      expect(
        rows.map((r) => `${r.tablename}.${r.policyname}`),
        'a policy now consults org_modules — the Owner Console badge claims the rows are unaffected by disabling',
      ).toEqual([])
      // CONTROL: the query really can see policies, so the empty result above is
      // a fact about org_modules and not about a catalog read that returns
      // nothing (the exact vacuity trap docs/03's test-discipline section
      // records from the 2026-08-04 session).
      const [row] = await sql<{ count: number }[]>`
        select count(*)::int as count from pg_policies where schemaname = 'public'
      `
      expect(row!.count, 'pg_policies returned almost nothing — the assertion above is vacuous').toBeGreaterThan(50)
    } finally {
      await sql.end()
    }
  })

  it('the classroom student surface reaches review comments through the SUBMISSION, never as a bare table', () => {
    // Review finding 1, as a declaration test. `cls_review_comments` was a
    // standalone role table with `subjectColumn: null` — directly under a
    // comment saying the rows are ABOUT the student as reviewee — so a student's
    // tab rendered EVERY student's peer-review comments, badged "not per-person"
    // like a class-wide announcement. The fix mirrors
    // cls_comments_for_my_submission(): an embed under a parent whose subject
    // column IS the reviewee.
    const student = getModule('classroom')!.viewAs.surfaces.student!
    const bare = student.role.find((t) => t.table === 'cls_review_comments')
    expect(
      bare,
      'cls_review_comments is a standalone role table on the student surface again — it carries no ' +
        'column naming the reviewee, so it can only render class-wide (docs/03 #18)',
    ).toBeUndefined()

    const parent = student.role.find((t) => (t.embed ?? []).some((e) => e.table === 'cls_review_comments'))
    expect(
      parent,
      'nothing embeds cls_review_comments — the student surface no longer shows peer feedback at all',
    ).toBeDefined()
    expect(parent!.table).toBe('cls_submissions')
    // The whole point of the hop: the PARENT is per-person, so the embed
    // inherits the filter. An embed under an unfiltered parent leaks exactly as
    // the bare table did.
    expect(
      parent!.subjectColumn,
      'the parent of the review-comment embed is not per-person, so the embed is unfiltered',
    ).toBe('student_id')
  })

  it('and that hop really filters: one student’s render shows no other student’s comments', async () => {
    // The declaration test above cannot tell you the join works. This renders
    // the surface exactly as apps/web/lib/view-as.ts builds it, as the
    // superadmin — the caller the Owner Console actually uses.
    const owner = await signIn('owner@demo.local')
    const charlie = await signIn('charlie@demo.local')
    const charlieId = (await charlie.auth.getUser()).data.user!.id
    const orgId = (await alice.from('orgs').select('id').eq('slug', 'demo-a').single()).data!.id

    const { data: every, error } = await owner
      .from('cls_review_comments')
      .select('id, submission:cls_submissions(student_id)')
      .eq('org_id', orgId)
    expect(error).toBeNull()
    const all = (every ?? []) as unknown as { id: string; submission: { student_id: string } | null }[]

    // TWO CONTROLS, both load-bearing. Comments must exist, and they must sit on
    // MORE THAN ONE student's submission — with comments on a single submission
    // a broken filter is indistinguishable from a working one, which is why the
    // 2026-08-06 fixture seeded them CROSS-AUTHORED.
    expect(all.length, 'no review comments seeded — this test would prove nothing').toBeGreaterThan(0)
    const reviewees = new Set(all.map((r) => r.submission?.student_id).filter(Boolean))
    expect(
      reviewees.size,
      'every comment sits on ONE student’s submission — the filter is unfalsifiable',
    ).toBeGreaterThan(1)

    const { data: rendered } = await owner
      .from('cls_submissions')
      .select('id, student_id, peer_review_comments:cls_review_comments(id)')
      .eq('org_id', orgId)
      .eq('student_id', charlieId)
    const subs = (rendered ?? []) as unknown as { student_id: string; peer_review_comments: { id: string }[] }[]
    expect(subs.length, 'the subject has no submissions in this class').toBeGreaterThan(0)
    expect(subs.every((s) => s.student_id === charlieId)).toBe(true)
    const shown = new Set(subs.flatMap((s) => (s.peer_review_comments ?? []).map((c) => c.id)))
    expect(shown.size, 'the render shows NO comments at all — the negative below would be vacuous').toBeGreaterThan(0)

    const others = all.filter((r) => r.submission && r.submission.student_id !== charlieId)
    expect(others.length, 'no comments on other students exist to leak').toBeGreaterThan(0)
    for (const o of others) {
      expect(
        shown.has(o.id),
        `a comment on another student’s submission is rendered on this student’s surface`,
      ).toBe(false)
    }
  })

  it('the superadmin can read every declared surface table — including embeds', async () => {
    // §8.1 point 1 as a POSITIVE, for the caller the Owner Console uses. The
    // in-module version of this test asserts it for the professor; nothing
    // asserted it for the superadmin, and that is exactly how `sal_locations`
    // came to return zero rows to them with NO ERROR after 20260726010000 split
    // a `for all` policy per-command (the whole reason 20260806010000 exists).
    const owner = await signIn('owner@demo.local')
    let checked = 0
    for (const mod of moduleRegistry) {
      const decl = mod.viewAs
      for (const [position, surface] of Object.entries(decl.surfaces)) {
        for (const t of surface.role) {
          const embeds = (t.embed ?? []).map((e) => `${e.alias}:${e.table}(${e.columns.join(',')})`)
          const { error } = await owner
            .from(t.table)
            .select([...t.columns, ...embeds].join(', '))
            .limit(1)
          expect(error, `${mod.key}/${position}/${t.table}: ${JSON.stringify(error)}`).toBeNull()
          checked++
        }
      }
      if (decl.scopeEntity) {
        const { error } = await owner.from(decl.scopeEntity.table).select(decl.scopeEntity.idColumn).limit(1)
        expect(error, `${mod.key} scopeEntity ${decl.scopeEntity.table}: ${JSON.stringify(error)}`).toBeNull()
        checked++
      }
    }
    expect(checked, 'no surface tables were checked').toBeGreaterThan(0)
  })

  it('the scope entity is not merely error-free for the superadmin but actually RETURNS rows', async () => {
    // The error-free assertion above would have PASSED throughout the
    // sal_locations outage: the read succeeded and returned zero rows. That is
    // the vacuity rule in its nastiest form — a passing test whose subject is
    // invisible. So: for every module whose entity table holds rows at all, the
    // superadmin must see some. A silent empty scope-entity read empties every
    // scoped section of every surface at once and looks like a finding about the
    // position rather than a policy gap.
    const owner = await signIn('owner@demo.local')
    const sql = postgres(dbUrl)
    try {
      let checked = 0
      for (const mod of moduleRegistry) {
        const entity = mod.viewAs.scopeEntity
        if (!entity) continue
        // CONTROL, read past RLS entirely: does the table hold anything?
        const [row] = await sql<{ count: number }[]>`select count(*)::int as count from ${sql(entity.table)}`
        if (row!.count === 0) continue // genuinely empty; nothing to prove here
        const { data, error } = await owner.from(entity.table).select(entity.idColumn).limit(1)
        expect(error, `${mod.key}/${entity.table}: ${JSON.stringify(error)}`).toBeNull()
        expect(
          (data ?? []).length,
          `${entity.table} holds ${row!.count} rows but the superadmin reads none — every scoped ` +
            `section of every ${mod.key} surface renders blank, and the page cannot tell you why`,
        ).toBeGreaterThan(0)
        checked++
      }
      expect(checked, 'no module scope entity was checked').toBeGreaterThan(0)
    } finally {
      await sql.end()
    }
  })
})

// ---------------------------------------------------------------------------
// THE SUPERADMIN LOOKUP LOG (migration 20260807010000; docs/15 2026-08-06/07
// decision 5; docs/12 checklist item 9). Built 2026-08-07.
//
// These are the adversarial review's findings turned into tests. The one that
// matters most is the RANK-INVERSION test: the whole reason this table has no
// module-rank read arm is that `module_position_rank()` returns 0 for anything
// unmapped and never null, so a rank arm written the obvious way would let every
// rank-1 position holder on the platform outrank the platform operator. That is
// a claim about live policy behaviour, so it gets a live test with a control.
//
// EVERY NEGATIVE HERE CARRIES A NON-EMPTINESS CONTROL (docs/03 #18's vacuity
// rule). "X cannot read the log" passes trivially against an empty table, so
// each block writes a real row as the superadmin and asserts the superadmin CAN
// see it before asserting that anyone else cannot.
//
// Note the table is genuinely append-only, so these tests cannot clean up after
// themselves — rows accumulate across runs by design. Every assertion below is
// therefore written against a row this test just created, never against a count.
// ---------------------------------------------------------------------------
describe('superadmin lookup log (2026-08-07)', () => {
  let owner: SupabaseClient   // the local superadmin
  let alice: SupabaseClient   // org owner of demo-salon, professor in demo-a
  let dana: SupabaseClient    // salon WORKER - rank 1, the inversion candidate
  let frank: SupabaseClient   // salon ADMIN - rank 3, the highest module rank
  let charlie: SupabaseClient // student / salon customer - rank 0
  let salonOrg: string
  let ownerId: string
  let charlieId: string

  const errored = (r: { error: unknown }) => r.error != null
  const idOf = async (c: SupabaseClient) => (await c.auth.getUser()).data.user!.id

  /** Write one real log row as the superadmin and hand back its id. */
  async function logAs(entry: Record<string, unknown>): Promise<string> {
    const { data, error } = await owner
      .from('superadmin_lookup_log')
      .insert(entry)
      .select('id')
      .single()
    if (error) throw new Error(`log insert failed: ${error.message}`)
    return data!.id as string
  }

  beforeAll(async () => {
    owner = await signIn('owner@demo.local')
    alice = await signIn('alice@demo.local')
    dana = await signIn('dana@demo.local')
    frank = await signIn('frank@demo.local')
    charlie = await signIn('charlie@demo.local')
    salonOrg = (await alice.from('orgs').select('id').eq('slug', 'demo-salon').single()).data!.id
    ownerId = await idOf(owner)
    charlieId = await idOf(charlie)
  })

  it('CONTROL: the superadmin can write a row and read it back (every negative below depends on this)', async () => {
    const id = await logAs({ tool: 'data-browser', org_id: salonOrg, subject_user_id: charlieId })
    const { data } = await owner.from('superadmin_lookup_log').select('id, actor_user_id, tool').eq('id', id)
    expect((data ?? []).length, 'the superadmin cannot read the row it just wrote').toBe(1)
    expect(data![0]!.actor_user_id).toBe(ownerId)
  })

  it('THE RANK INVERSION: no module-position holder can read a superadmin row, at ANY rank', async () => {
    // The central test of this table. `module_position_rank` returns 0 for an
    // unmapped pair and never null, so a naively-written appointment-rule arm
    // would compute the superadmin's rank as 0 and let anyone at rank >= 1 read
    // the operator's entire cross-tenant lookup history. dana is a salon worker
    // (rank 1) and frank a salon admin (rank 3) - the bottom and top of a real
    // module ladder, both inside the very org the row names.
    const id = await logAs({ tool: 'data-browser', org_id: salonOrg, subject_user_id: charlieId })

    expect((await owner.from('superadmin_lookup_log').select('id').eq('id', id)).data?.length,
      'CONTROL: the row must be readable by someone or the negatives are vacuous').toBe(1)

    for (const [who, client] of [['dana (worker, rank 1)', dana], ['frank (admin, rank 3)', frank]] as const) {
      const { data } = await client.from('superadmin_lookup_log').select('id').eq('id', id)
      expect(data ?? [], `${who} can read a superadmin lookup row`).toEqual([])
    }
  })

  it('an ORG ADMIN cannot read it either - deliberately unlike view_as_sessions', async () => {
    // view_as_sessions gives org admins a whole-org read, because overseeing
    // view-as inside your own tenant is auditing. This table is the opposite
    // direction: it records what the PLATFORM OPERATOR did, across tenants, and
    // a tenant read arm would republish operator activity into every tenant's
    // audit view - the exact objection that made the 2026-08-06 build ship
    // unlogged before the separate-table counter-proposal dissolved it.
    const id = await logAs({ tool: 'data-browser', org_id: salonOrg, subject_user_id: charlieId })
    expect((await owner.from('superadmin_lookup_log').select('id').eq('id', id)).data?.length).toBe(1)
    // alice is org owner of demo-salon, so is_org_admin(salonOrg) is true for her.
    expect((await alice.from('superadmin_lookup_log').select('id').eq('id', id)).data ?? []).toEqual([])
  })

  it('the SUBJECT of a lookup cannot read rows about themselves (the notify question stays closed)', async () => {
    // docs/15 decision 5's two-people trap: hierarchy answers who may read BY
    // ACTOR; reading BY SUBJECT is 8.1 point 6's notify-the-target question and
    // is deliberately still open. Shipping it by accident would be a product
    // decision made in a migration.
    const id = await logAs({ tool: 'data-browser', org_id: salonOrg, subject_user_id: charlieId })
    expect((await owner.from('superadmin_lookup_log').select('id').eq('id', id)).data?.length).toBe(1)
    expect((await charlie.from('superadmin_lookup_log').select('id').eq('id', id)).data ?? []).toEqual([])
  })

  it('the actor is SERVER-STAMPED - a forged actor_user_id is discarded, not honoured', async () => {
    // The one property that would make this log worse than no log: rows
    // attributing your own lookups to somebody else.
    const id = await logAs({
      tool: 'data-browser',
      org_id: salonOrg,
      subject_user_id: charlieId,
      actor_user_id: charlieId, // a lie the guard must overwrite
    })
    const { data } = await owner.from('superadmin_lookup_log').select('actor_user_id').eq('id', id).single()
    expect(data!.actor_user_id, 'a client-supplied actor_user_id survived the guard').toBe(ownerId)
  })

  it('a NON-superadmin cannot write to the log at all', async () => {
    for (const [who, client] of [['alice (org owner)', alice], ['frank (salon admin)', frank]] as const) {
      const r = await client.from('superadmin_lookup_log').insert({
        tool: 'data-browser', org_id: salonOrg, subject_user_id: charlieId,
      })
      expect(errored(r), `${who} wrote a row to the superadmin log`).toBe(true)
    }
  })

  it('the log is APPEND-ONLY - no UPDATE, no DELETE, enforced at the privilege layer', async () => {
    const id = await logAs({ tool: 'data-browser', org_id: salonOrg, subject_user_id: charlieId })
    expect(errored(await owner.from('superadmin_lookup_log').update({ tool: 'view-as' }).eq('id', id)),
      'the superadmin could UPDATE an append-only audit row').toBe(true)
    expect(errored(await owner.from('superadmin_lookup_log').delete().eq('id', id)),
      'the superadmin could DELETE an append-only audit row').toBe(true)
    // Still there afterwards - the refusals above were real, not silent no-ops.
    expect((await owner.from('superadmin_lookup_log').select('id').eq('id', id)).data?.length).toBe(1)
  })

  it('a stranger reaches the log at neither the privilege nor the row layer', async () => {
    const anon = createClient(url, anonKey, { auth: { persistSession: false } })
    const read = await anon.from('superadmin_lookup_log').select('*').limit(1)
    expect(read.error?.code, JSON.stringify(read.error)).toBe('42501')
    const write = await anon.from('superadmin_lookup_log').insert({
      tool: 'data-browser', org_id: salonOrg, subject_user_id: charlieId,
    })
    expect(errored(write)).toBe(true)
  })

  it('the shape CHECK refuses rows that contradict the column documentation', async () => {
    // The prose invariants made structural: a data-browser row has no module,
    // position or scope; a view-as row must name both a module and a position.
    // Without this, an audit row can silently contradict this table's own docs
    // and a reader has no way to tell it from a true one.
    expect(errored(await owner.from('superadmin_lookup_log').insert({
      tool: 'data-browser', org_id: salonOrg, subject_user_id: charlieId, position: 'manager',
    })), 'a data-browser row was allowed to carry a position').toBe(true)

    expect(errored(await owner.from('superadmin_lookup_log').insert({
      tool: 'view-as', org_id: salonOrg, position: 'manager',
    })), 'a view-as row was allowed with no module_key').toBe(true)

    expect(errored(await owner.from('superadmin_lookup_log').insert({
      tool: 'view-as', org_id: salonOrg, module_key: 'nail-salon',
    })), 'a view-as row was allowed with no position').toBe(true)

    expect(errored(await owner.from('superadmin_lookup_log').insert({
      tool: 'browsing-around', org_id: salonOrg, subject_user_id: charlieId,
    })), 'an unknown tool name was accepted').toBe(true)
  })

  it('a scope_ref from a DIFFERENT org or module is refused (cross-tenant audit pollution)', async () => {
    // A scope node belongs to exactly one (org, module). Without this check the
    // row could name org A while pointing at a node in org B, and the reader
    // would attribute the lookup to the wrong tenant's scope.
    const foreign = (await alice
      .from('module_scope_nodes')
      .select('id, org_id, module_key')
      .neq('org_id', salonOrg)
      .limit(1)
      .maybeSingle()).data
    expect(foreign, 'CONTROL: no scope node outside demo-salon exists, so this test proves nothing').not.toBeNull()

    expect(errored(await owner.from('superadmin_lookup_log').insert({
      tool: 'view-as', org_id: salonOrg, module_key: 'nail-salon',
      position: 'manager', scope_ref: foreign!.id,
    })), 'a log row named a scope node belonging to another org').toBe(true)
  })

  it('the log outlives what it describes WITHOUT making it undeletable (the ON DELETE SET NULL trap)', async () => {
    // THE TEST FOR THE TRAP THE REVIEW ALMOST INTRODUCED. Append-only is
    // enforced by grants, never by a before-update/delete trigger, because
    // Postgres implements `ON DELETE SET NULL` as a real UPDATE on this table.
    // The same reasoning rules out any CHECK forbidding the null an FK action is
    // about to write - a proposed `subject_user_id is not null` clause would
    // have made every person ever browsed permanently undeletable.
    //
    // So: name a scope node, delete the node, and assert BOTH halves - the
    // delete succeeds (nothing became undeletable) and the log row survives with
    // a nulled reference (the log outlived what it described).
    const node = (await alice.from('module_scope_nodes').insert({
      org_id: salonOrg, module_key: 'nail-salon', name: 'RLS log FK probe',
    }).select('id').single()).data
    expect(node, 'CONTROL: could not create a scope node, so this test proves nothing').not.toBeNull()

    const id = await logAs({
      tool: 'view-as', org_id: salonOrg, module_key: 'nail-salon',
      position: 'manager', scope_ref: node!.id,
    })

    const del = await alice.from('module_scope_nodes').delete().eq('id', node!.id)
    expect(del.error, 'deleting a scope node named by the log FAILED - something is undeletable').toBeNull()
    expect((await alice.from('module_scope_nodes').select('id').eq('id', node!.id)).data ?? [],
      'CONTROL: the node is really gone, so the assertion below is about a real FK action').toEqual([])

    const { data } = await owner.from('superadmin_lookup_log').select('id, scope_ref').eq('id', id).single()
    expect(data, 'the log row vanished with the thing it described').not.toBeNull()
    expect(data!.scope_ref, 'the FK action should have nulled the reference, not deleted the row').toBeNull()
  })
})

// ---------------------------------------------------------------------------
// ENGAGEMENT MONITORING PHASE 1 — LOGIN CAPTURE (docs/17, 20260809010000).
//
// WHY THIS BLOCK EXISTS IN THE CI SUITE AND NOT ONLY IN A PROBE SCRIPT: the
// migration makes four claims about test coverage in its own comments, and an
// adversarial review (2026-08-09) correctly called them out as FALSE at the time
// they were written — the tests did not exist yet, so nothing stopped someone
// editing `interval '90 days'` to `interval '1 day'`. These are those tests. A
// migration comment is an assertion a future reader trusts and acts on, so each
// of the four is now falsifiable here:
//
//   1. "no api role holds any write privilege on either table"      -> READ-ONLY test
//   2. "THE 90 IS ASSERTED BY THE TEST SUITE against pg_get_functiondef" -> window test
//   3. "the pruner never touches login_rollup ... asserted in the RLS suite"  -> prune test
//   4. "EXECUTE granted to nobody"                                   -> pruner ACL test
//
// EVERY NEGATIVE CARRIES A NON-EMPTINESS CONTROL (docs/03's vacuity rule). "dana
// cannot read the login log" passes trivially against an empty table, so each
// block first proves the superadmin CAN read real rows.
//
// A NOTE ON WHAT ONLY PROD CAN SETTLE, so nobody mistakes this file for
// complete: the local stack has no `ALTER DEFAULT PRIVILEGES FOR ROLE postgres`,
// so `service_role` would hold nothing on a new table here even WITHOUT the
// migration's revoke naming it. Prod grants the full set including the
// whole-table wipe privilege. The service_role assertions below are therefore
// true-but-weak locally and are the reason
// scripts/prod-verify-login-events.mts exists.
// ---------------------------------------------------------------------------
describe('login capture (engagement monitoring phase 1, 2026-08-09)', () => {
  const dbUrl = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''

  let owner: SupabaseClient    // the local superadmin — the only legitimate reader
  let aliceL: SupabaseClient   // org owner of demo-salon, professor in demo-a
  let danaL: SupabaseClient    // salon WORKER — rank 1, the inversion candidate
  let frankL: SupabaseClient   // salon ADMIN — rank 3, top of a real module ladder
  let charlieL: SupabaseClient // student / salon customer — genuinely unranked
  let melId: string

  const errored = (r: { error: unknown }) => r.error != null

  const eventsOf = async (userId: string) =>
    ((await owner.from('login_events').select('id, occurred_at').eq('user_id', userId)).data ?? [])
  const rollupOf = async (userId: string) =>
    (await owner.from('login_rollup').select('*').eq('user_id', userId).maybeSingle()).data as
      | { observed_logins: number; last_login_at: string; first_observed_login_at: string | null }
      | null

  beforeAll(async () => {
    owner = await signIn('owner@demo.local')
    aliceL = await signIn('alice@demo.local')
    danaL = await signIn('dana@demo.local')
    frankL = await signIn('frank@demo.local')
    charlieL = await signIn('charlie@demo.local')
    melId = await userIdOf('mel@demo.local')
  })

  it('CONTROL: a real sign-in is CAPTURED — one new event, and the rollup counts it', async () => {
    // The control the whole feature rests on, and the one docs/17 §2 exists to
    // protect: a table that looks right can be permanently empty. Every negative
    // below is meaningless unless capture demonstrably works here.
    const before = await eventsOf(melId)
    const rollupBefore = await rollupOf(melId)

    await signIn('mel@demo.local')

    const after = await eventsOf(melId)
    expect(after.length, 'a sign-in did not produce a login_events row — capture is broken')
      .toBe(before.length + 1)

    const rollupAfter = await rollupOf(melId)
    expect(rollupAfter, 'no login_rollup row after a sign-in').not.toBeNull()
    expect(rollupAfter!.observed_logins, 'the rollup did not count the sign-in')
      .toBe((rollupBefore?.observed_logins ?? 0) + 1)
    expect(rollupAfter!.first_observed_login_at,
      'first_observed_login_at must be set once this log has observed a login').not.toBeNull()
  })

  it('a token REFRESH is not a login — the count means sign-ins, not sessions', async () => {
    // This is what separates a login count from a noise count. Measured against
    // GoTrue before the migration was written (a refresh does not advance
    // last_sign_in_at, so the trigger never fires); asserted here so a future
    // GoTrue upgrade that changes it fails the build instead of silently
    // inflating every engagement number on the platform.
    const client = await signIn('mel@demo.local')          // one real login
    const before = (await eventsOf(melId)).length

    const { error } = await client.auth.refreshSession()
    expect(error, 'CONTROL: the refresh itself failed, so this proves nothing').toBeNull()

    expect((await eventsOf(melId)).length, 'a token refresh was recorded as a login')
      .toBe(before)
  })

  it('THE READ RULE: only the superadmin reads either table, at ANY module rank', async () => {
    // The rank-0 inversion, live. `module_position_rank` returns 0 for an
    // unmapped pair and never null, so a naively-written hierarchy arm would
    // compute an unranked SUBJECT as rank 0 and let every rank-1 holder read the
    // engagement of most of the org. dana is a salon worker (rank 1), frank a
    // salon admin (rank 3) — bottom and top of a real ladder — and alice owns
    // the org outright.
    const ownerEvents = await owner.from('login_events').select('id').limit(5)
    const ownerRollup = await owner.from('login_rollup').select('user_id').limit(5)
    expect((ownerEvents.data ?? []).length,
      'CONTROL: the superadmin reads no login events, so every negative below is vacuous')
      .toBeGreaterThan(0)
    expect((ownerRollup.data ?? []).length,
      'CONTROL: the superadmin reads no rollup rows, so every negative below is vacuous')
      .toBeGreaterThan(0)

    for (const [who, client] of [
      ['dana (salon worker, rank 1)', danaL],
      ['frank (salon admin, rank 3)', frankL],
      ['alice (org owner)', aliceL],
      ['charlie (unranked customer)', charlieL],
    ] as const) {
      expect((await client.from('login_events').select('id')).data ?? [],
        `${who} can read login events`).toEqual([])
      expect((await client.from('login_rollup').select('user_id')).data ?? [],
        `${who} can read the login rollup`).toEqual([])
    }
  })

  it('a person cannot read their OWN login history either (no self-read arm was shipped)', async () => {
    // Deliberate: letting people see their own sign-ins is defensible and may be
    // right later, but it is a PRODUCT decision about disclosure and docs/17 §9
    // settles only the notice question. Shipping it inside a capture migration
    // would be deciding it by accident. dana has certainly signed in — beforeAll
    // did it — so this is a real absence, not an empty table.
    const danaId = await userIdOf('dana@demo.local')
    expect((await eventsOf(danaId)).length,
      'CONTROL: dana has no captured logins, so the negative below is vacuous').toBeGreaterThan(0)
    expect((await danaL.from('login_events').select('id').eq('user_id', danaId)).data ?? [],
      'dana can read her own login history').toEqual([])
  })

  it('both tables are READ-ONLY to every api role — not even the superadmin may write', async () => {
    // MIGRATION CLAIM 1. Stronger than the append-only the other two logs get:
    // they grant INSERT to authenticated because the console writes their rows as
    // the caller. Nothing here has a user-facing write path at all, so no api
    // role holds INSERT either — the only writer is the trigger, running as owner.
    const row = (await owner.from('login_events').select('id, user_id').limit(1).single()).data
    expect(row, 'CONTROL: no login event to attempt writes against').not.toBeNull()

    expect(errored(await owner.from('login_events').insert({ user_id: row!.user_id })),
      'the superadmin could INSERT a login event').toBe(true)
    expect(errored(await owner.from('login_events').update({ occurred_at: new Date().toISOString() })
      .eq('id', row!.id)), 'the superadmin could UPDATE a login event').toBe(true)
    expect(errored(await owner.from('login_events').delete().eq('id', row!.id)),
      'the superadmin could DELETE a login event').toBe(true)

    expect(errored(await owner.from('login_rollup').insert({ user_id: row!.user_id, last_login_at: new Date().toISOString() })),
      'the superadmin could INSERT a rollup row').toBe(true)
    expect(errored(await owner.from('login_rollup').update({ observed_logins: 999 }).eq('user_id', row!.user_id)),
      'the superadmin could UPDATE a rollup row').toBe(true)
    expect(errored(await owner.from('login_rollup').delete().eq('user_id', row!.user_id)),
      'the superadmin could DELETE a rollup row').toBe(true)

    // The refusals were real, not silent no-ops.
    expect((await owner.from('login_events').select('id').eq('id', row!.id)).data?.length,
      'the row is gone — one of the refusals above was not a refusal').toBe(1)
  })

  it('a stranger and the service role reach neither table at the privilege layer', async () => {
    const anon = createClient(url, anonKey, { auth: { persistSession: false } })
    for (const table of ['login_events', 'login_rollup'] as const) {
      const read = await anon.from(table).select('*').limit(1)
      expect(read.error?.code, `anon read ${table}: ${JSON.stringify(read.error)}`).toBe('42501')
    }
    // service_role holds nothing either — but see this block's header: locally
    // that is true even without the revoke, so this assertion is weak HERE and
    // is the prod verifier's job to make strong.
    if (serviceKey) {
      const svc = createClient(url, serviceKey, { auth: { persistSession: false } })
      for (const table of ['login_events', 'login_rollup'] as const) {
        expect(errored(await svc.from(table).select('id').limit(1)),
          `service_role can read ${table} (weak locally; prod is what counts)`).toBe(true)
      }
    }
  })

  it('NO api role may EXECUTE the pruner — the one exception to append-only is owner-only', async () => {
    // MIGRATION CLAIM 4, and the highest-value assertion in this block: this is
    // the only function on the platform that can delete from a log.
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const rows = (await sql`
        select r.rolname,
               has_function_privilege(r.rolname, 'public.login_events_prune()', 'execute') as prune,
               has_function_privilege(r.rolname, 'public.is_superadmin()', 'execute')      as control
        from pg_roles r
        where r.rolname in ('postgres', 'authenticated', 'service_role', 'anon')
      `) as unknown as { rolname: string; prune: boolean; control: boolean }[]
      const of = (role: string) => rows.find((r) => r.rolname === role)

      // THE CONTROL that makes the negatives mean something: the same query
      // shape reports TRUE for a function that really is granted to these roles.
      // Without it, a typo'd function signature would report false for everyone
      // and this test would pass while checking nothing.
      expect(of('authenticated')?.control,
        'CONTROL: has_function_privilege reports false for a function that IS granted — the probe is broken')
        .toBe(true)

      expect(of('postgres')?.prune, 'the owner cannot execute the pruner — retention can never run').toBe(true)
      for (const role of ['authenticated', 'service_role', 'anon']) {
        expect(of(role)?.prune, `${role} can EXECUTE the log pruner`).toBe(false)
      }
    } finally {
      await sql.end()
    }

    // And in practice, through the API the app and worker actually use.
    expect(errored(await owner.rpc('login_events_prune')),
      'the superadmin could invoke the pruner over PostgREST').toBe(true)
    if (serviceKey) {
      const svc = createClient(url, serviceKey, { auth: { persistSession: false } })
      expect(errored(await svc.rpc('login_events_prune')),
        'service_role could invoke the pruner over PostgREST').toBe(true)
    }
  })

  it('the pruner is NOT security definer, and its 90-day window is a literal nobody can pass in', async () => {
    // MIGRATION CLAIM 2. A `prune(older_than interval)` would have been the
    // natural shape and the whole vulnerability — one caller passing
    // `interval '0 days'` empties the table. So: no arguments, and the window is
    // in the body where changing it requires a migration and trips this test.
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const rows = (await sql`
        select p.prosecdef, p.pronargs, pg_get_functiondef(p.oid) as def
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'login_events_prune'
      `) as unknown as { prosecdef: boolean; pronargs: number; def: string }[]

      expect(rows.length, 'CONTROL: login_events_prune not found — the assertions below are vacuous').toBe(1)
      const fn = rows[0]!
      expect(fn.prosecdef,
        'the pruner became SECURITY DEFINER — it must stay invoker so it can never exceed its caller').toBe(false)
      expect(fn.pronargs,
        'the pruner grew a parameter — the retention window must not be caller-supplied').toBe(0)
      expect(fn.def, 'the 90-day retention window changed without a founder decision')
        .toMatch(/interval\s+'90 days'/)
      // The lock_timeout is what stops a lock wait inside the capture trigger
      // riding the enclosing statement to the 120s cluster statement_timeout and
      // taking GoTrue's sign-in down with it (review finding, 2026-08-09).
      const trg = (await sql`
        select pg_get_functiondef(p.oid) as def
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'capture_login'
      `) as unknown as { def: string }[]
      expect(trg.length, 'CONTROL: capture_login not found').toBe(1)
      expect(trg[0]!.def, 'capture_login lost its bounded lock_timeout — a lock wait can now fail a sign-in')
        .toMatch(/SET\s+lock_timeout/i)
    } finally {
      await sql.end()
    }
  })

  it('the pruner deletes ONLY rows past the window, and NEVER touches the rollup', async () => {
    // MIGRATION CLAIM 3. Run as the owner over a direct connection, which is
    // exactly how the worker invokes it.
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const [old] = (await sql`
        insert into public.login_events (user_id, occurred_at)
        values (${melId}, now() - interval '91 days') returning id`) as unknown as { id: string }[]
      const [recent] = (await sql`
        insert into public.login_events (user_id, occurred_at)
        values (${melId}, now() - interval '89 days') returning id`) as unknown as { id: string }[]

      const rollupBefore = await rollupOf(melId)
      expect(rollupBefore, 'CONTROL: no rollup row for mel, so the no-touch assertion is vacuous').not.toBeNull()

      const pruned = (await sql`select public.login_events_prune() as n`) as unknown as { n: string }[]
      expect(Number(pruned[0]!.n), 'the pruner deleted nothing — the 91-day row should have gone')
        .toBeGreaterThanOrEqual(1)

      const survivors = (await sql`
        select id from public.login_events where id in (${old!.id}, ${recent!.id})
      `) as unknown as { id: string }[]
      const ids = survivors.map((r) => r.id)
      expect(ids, 'the 91-day row survived the prune').not.toContain(old!.id)
      expect(ids, 'the 89-day row was pruned — the window is wrong, or it is not 90 days').toContain(recent!.id)

      const rollupAfter = await rollupOf(melId)
      expect(rollupAfter, 'the pruner deleted a rollup row').not.toBeNull()
      expect(rollupAfter!.observed_logins,
        'the pruner changed observed_logins — the permanent summary must survive pruning')
        .toBe(rollupBefore!.observed_logins)
      expect(rollupAfter!.last_login_at,
        'the pruner changed last_login_at — the permanent summary must survive pruning')
        .toBe(rollupBefore!.last_login_at)

      // Leave the table as we found it: the synthetic 89-day row is not a real login.
      await sql`delete from public.login_events where id = ${recent!.id}`
    } finally {
      await sql.end()
    }
  })

  it('no policy on either table has a rank arm, and none permits a write', async () => {
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const policies = (await sql`
        select tablename, policyname, cmd, qual, with_check
        from pg_policies where schemaname = 'public'
          and tablename in ('login_events', 'login_rollup')
      `) as unknown as { tablename: string; policyname: string; cmd: string; qual: string; with_check: string }[]
      const all = (await sql`
        select count(*)::int as n from pg_policies where schemaname = 'public'
      `) as unknown as { n: number }[]
      expect(all[0]!.n,
        'CONTROL: pg_policies returned almost nothing — a missing policy would read as correctly absent')
        .toBeGreaterThan(100)

      expect(policies.length, `expected exactly two policies, got ${JSON.stringify(policies.map((p) => p.policyname))}`).toBe(2)
      for (const p of policies) {
        expect(p.cmd, `${p.policyname} is not SELECT-only — a FOR ALL policy's USING silently covers SELECT`).toBe('SELECT')
        expect(String(p.qual), `${p.policyname} is not gated on is_superadmin()`).toMatch(/is_superadmin\(\)/)
        expect(/module_position_rank|module_roles|module_scope_covers/.test(`${p.qual} ${p.with_check}`),
          `${p.policyname} grew a module rank arm — this is the rank-0 inversion (docs/17 §7.1)`).toBe(false)
      }
    } finally {
      await sql.end()
    }
  })

  it('the capture trigger is BOUND and ENABLED on auth.users, not merely defined', async () => {
    // A function nothing fires is not a capture mechanism. Checked separately
    // from the function's existence for the same reason the superadmin log's
    // prod verifier does it.
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const rows = (await sql`
        select t.tgname, t.tgenabled
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'auth' and c.relname = 'users' and not t.tgisinternal
      `) as unknown as { tgname: string; tgenabled: string }[]

      // CONTROL: the long-live sibling trigger proves this query really reads
      // triggers in the `auth` schema — the exact place an information_schema
      // version of it would silently return nothing.
      expect(rows.map((r) => r.tgname),
        'CONTROL: on_auth_user_created not visible, so this query cannot see auth triggers at all')
        .toContain('on_auth_user_created')

      const capture = rows.find((r) => r.tgname === 'on_auth_user_login')
      expect(capture, 'the capture trigger is not bound to auth.users').toBeDefined()
      expect(capture!.tgenabled, 'the capture trigger is bound but DISABLED').toBe('O')
    } finally {
      await sql.end()
    }
  })

  it('a new account: no row until it signs in, captured on first sign-in, erased with the account', async () => {
    // Three properties in one lifecycle, because they only make sense together:
    //   * "never signed in" is represented by the ABSENCE of a rollup row — which
    //     is what the console reads to build the outreach list, and is the
    //     founder's primary question.
    //   * a brand-new account's FIRST sign-in is captured. This was worth
    //     asserting rather than assuming: if GoTrue set last_sign_in_at in the
    //     INSERT that creates the user, no UPDATE would fire and every user's
    //     first login would be missing.
    //   * `on delete cascade` really erases the history, and nothing became
    //     undeletable in the process (the trap that governs the other two logs).
    if (!serviceKey) return
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } })
    const email = `login-capture-probe-${Date.now()}@demo.local`
    const { data: created, error: createErr } = await admin.auth.admin.createUser({
      email, password: 'password123', email_confirm: true,
    })
    expect(createErr, `CONTROL: could not create the probe account: ${JSON.stringify(createErr)}`).toBeNull()
    const probeId = created!.user!.id

    try {
      expect(await eventsOf(probeId), 'a freshly created account already has login events').toEqual([])
      expect(await rollupOf(probeId),
        'a freshly created account has a rollup row — "never signed in" must be an ABSENT row').toBeNull()

      await signIn(email)

      expect((await eventsOf(probeId)).length, "a new account's FIRST sign-in was not captured").toBe(1)
      const rollup = await rollupOf(probeId)
      expect(rollup, 'no rollup row after the first sign-in').not.toBeNull()
      expect(rollup!.observed_logins).toBe(1)
      expect(rollup!.first_observed_login_at, 'first_observed_login_at unset on a first-ever login').not.toBeNull()
    } finally {
      const { error: delErr } = await admin.auth.admin.deleteUser(probeId)
      expect(delErr, 'deleting the account FAILED — the login log made a user undeletable').toBeNull()
    }

    expect(await eventsOf(probeId), 'login events survived account erasure').toEqual([])
    expect(await rollupOf(probeId), 'the rollup row survived account erasure').toBeNull()
  })
})

describe('org-scoped activity (engagement monitoring phase 2, 20260810010000)', () => {
  // Ports scripts/verify-activity-capture.mts — THAT SCRIPT IS THE SPEC, read it
  // before changing anything here. Two properties of it matter enough to
  // restate rather than silently copy: every negative below carries a
  // non-emptiness CONTROL first (a passing negative proves nothing unless
  // something nearby proves the subject exists — docs/03's vacuity rule), and
  // both `anon` and `service_role` are exercised, not only signed-in users.
  //
  // UNLIKE THE PROBE SCRIPT, THIS SUITE DOES NOT WIPE EITHER TABLE. The probe
  // is meant to run standalone and repeatedly against a throwaway local stack,
  // so it deletes from both tables first (loopback-guarded, because
  // activity_rollup is permanent and cannot be backfilled). This suite runs
  // alongside every other describe block in this file, writing to the same
  // database, so a full wipe here would be destructive to unrelated tests. Every
  // assertion below is instead scoped to a specific (user, action) pair and
  // measured as a BEFORE/AFTER delta rather than an absolute count, so a second
  // run against leftovers from a first one still passes for the right reason —
  // the same discipline the login-capture block above already follows.
  const dbUrl = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''

  let owner: SupabaseClient       // the local superadmin — the only legitimate reader
  let dana: SupabaseClient        // salon WORKER — holds an unscoped module grant
  let charlie: SupabaseClient     // salon CUSTOMER — holds an explicit customer grant
  let grace: SupabaseClient       // salon manager SCOPED to Uptown
  let bobFixture: SupabaseClient  // admin of Demo Org B — NOT a salon member, until the fixture at the end of this block

  let salon: string  // demo-salon org id
  let orgB: string   // demo-b org id — dana is not a member here
  let danaId: string
  let charlieId: string
  let graceId: string
  let bobId: string

  const errored = (r: { error: unknown }) => r.error != null

  // Scoped, delta-safe readers — never a full-table read, so a second run
  // against leftovers from a first one measures the right thing rather than an
  // absolute count that a prior run has already inflated.
  const eventsOf = async (userId: string, action: string) =>
    ((await owner.from('activity_events').select('*').eq('user_id', userId).eq('action', action)
      .order('occurred_at', { ascending: false })).data ?? [])
  const rollupOf = async (userId: string, orgId: string, moduleKey: string, action: string) =>
    (await owner.from('activity_rollup').select('*')
      .eq('user_id', userId).eq('org_id', orgId).eq('module_key', moduleKey).eq('action', action)
      .maybeSingle()).data as { observed_actions: number; action: string } | null

  beforeAll(async () => {
    owner = await signIn('owner@demo.local')
    dana = await signIn('dana@demo.local')
    charlie = await signIn('charlie@demo.local')
    grace = await signIn('grace@demo.local')
    bobFixture = await signIn('bob@demo.local')

    salon = (await owner.from('orgs').select('id').eq('slug', 'demo-salon').single()).data!.id as string
    orgB = (await owner.from('orgs').select('id').eq('slug', 'demo-b').single()).data!.id as string
    danaId = await userIdOf('dana@demo.local')
    charlieId = await userIdOf('charlie@demo.local')
    graceId = await userIdOf('grace@demo.local')
    bobId = await userIdOf('bob@demo.local')
  })

  afterAll(async () => {
    // The empty-actor_grants fixture (last test in this block) adds bob to
    // demo-salon's org_members so it can prove the no-module_roles case. Every
    // other bob-adding fixture in this file removes that seat in its own
    // afterAll (see e.g. the scoped-authority block above) — match that
    // convention rather than leaving bob a permanent active salon member,
    // which would silently affect any later test/e2e run that assumes he
    // isn't one. Safe to run even if the fixture test never got that far
    // (DELETE on a row that was never inserted is a no-op).
    await owner.from('org_members').delete().eq('org_id', salon).eq('user_id', bobId)

    // CRITICAL: this block's own beforeAll signs in as grace (the seed's
    // ONLY scoped nail-salon manager grant — needed to prove a SCOPED
    // {role, scope_ref} pair survives the write path). That real password
    // sign-in advances her last_sign_in_at, which phase 1's capture trigger
    // faithfully records into login_events/login_rollup. But
    // apps/web/e2e/platform.spec.ts's phase-3 engagement test relies on grace
    // having NEVER signed in anywhere in this shared database ("a real,
    // active Demo Salon member this whole e2e suite never signs in as") to
    // prove the "never signed in" reading of an absent rollup row. CI runs
    // `pnpm --filter @platform/db test` immediately before `pnpm test:e2e`
    // against the SAME database with no reset in between — so without this
    // cleanup, this suite deterministically breaks that e2e test on EVERY
    // run, not just occasionally (discovered 2026-08-20 when it did exactly
    // that). Both tables are read-only to every api role including the
    // superadmin (phase 1's whole point), so this can't go through `owner` —
    // it needs the raw owner-level connection, same as the pruner tests below.
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      await sql`delete from public.login_events where user_id = ${graceId}`
      await sql`delete from public.login_rollup where user_id = ${graceId}`
    } finally {
      await sql.end()
    }
  })

  it('view-as `emptyReason`: a SCOPED grant reads a declared surface table as zero-rows-NO-ERROR (docs/15 finding 6)', async () => {
    // THE PREMISE THE PER-TABLE HONESTY BADGE RESTS ON, proven against real
    // RLS rather than assumed (apps/web/lib/view-as.ts `tableReachable`).
    //
    // `RenderedSection.emptyReason` exists because an empty read and a
    // policy-denied read are INDISTINGUISHABLE over PostgREST — both are zero
    // rows with a null error — so a view-as section that renders "Nothing here"
    // may be reporting either. This asserts that shape really occurs, using the
    // seed's only scoped salon manager: grace governs Uptown, which has no
    // appointments, so she reads none ANYWHERE in the org even though the table
    // is full of Downtown rows.
    //
    // Lives here rather than in the e2e suite for a measured reason, recorded so
    // the next reader does not go looking: on 2026-08-28 NO console-reachable
    // combination produced this state (the superadmin reads >=1 row of all 28
    // declared surface tables across every org x module the Owner Console
    // offers), and the ONE in-module holder who does trip it is grace — whom the
    // e2e suite must never sign in as, because its phase-3 engagement test
    // depends on her having never signed in. This block already signs her in and
    // already cleans up her login rows in its afterAll, so the premise is
    // provable here and only here.
    const { data: seen, error } = await grace
      .from('sal_appointments')
      .select('id')
      .eq('org_id', salon)
      .limit(1)

    // The shape itself: NOT an error. An error would be a different (louder,
    // already-handled) case — `RenderedSection.error` renders its own red block.
    expect(error, `grace got an ERROR, not an empty read: ${JSON.stringify(error)}`).toBeNull()
    expect((seen ?? []).length, 'grace can see an appointment — the premise no longer holds').toBe(0)

    // NON-VACUITY (docs/03's rule): the zero above must be about grace's REACH,
    // not about an empty table. Without this the assertion would keep passing if
    // every appointment were deleted, and would then be proving nothing at all.
    const { data: exist } = await owner.from('sal_appointments').select('id').eq('org_id', salon).limit(1)
    expect(
      (exist ?? []).length,
      'demo-salon has NO appointments at all, so grace reading none proves nothing',
    ).toBeGreaterThan(0)
  })

  it('CONTROL: a salon worker can record an action, the superadmin reads it, and the rollup counts it BY ACTION', async () => {
    // Everything below is vacuous without this — the same role this block's
    // opening test plays for login capture.
    const action = 'appointment.booked_by_staff'
    const before = await eventsOf(danaId, action)
    const rollupBefore = await rollupOf(danaId, salon, 'nail-salon', action)

    const ins = await dana.from('activity_events').insert({ org_id: salon, module_key: 'nail-salon', action })
    expect(ins.error, `dana could not record ${action}: ${JSON.stringify(ins.error)}`).toBeNull()

    const after = await eventsOf(danaId, action)
    expect(after.length, 'the event is not readable by the superadmin').toBe(before.length + 1)

    const rollupAfter = await rollupOf(danaId, salon, 'nail-salon', action)
    expect(rollupAfter, 'no rollup row after a recorded action').not.toBeNull()
    expect(rollupAfter!.observed_actions, 'the rollup did not count the action')
      .toBe((rollupBefore?.observed_actions ?? 0) + 1)
    expect(rollupAfter!.action, 'rollup is not keyed on action (the 2026-08-11 change)').toBe(action)
  })

  it('the guard discards a forged user_id, occurred_at and actor_grants, and derives the real ones', async () => {
    const action = 'bill.paid'
    await dana.from('activity_events').insert({
      org_id: salon, module_key: 'nail-salon', action,
      user_id: charlieId,                                  // forged identity
      occurred_at: '2020-01-01T00:00:00Z',                 // forged time
      actor_grants: [{ role: 'admin', scope_ref: null }],  // forged authority
    })

    const rows = await eventsOf(danaId, action)
    expect(rows.length, 'CONTROL: the forged insert was not recorded at all').toBeGreaterThan(0)
    const forged = rows[0]! // occurred_at desc — the freshest row is the one just inserted

    expect(forged.user_id, 'a forged user_id was not discarded — the row does not belong to the caller')
      .toBe(danaId)
    expect(new Date(forged.occurred_at as string).getFullYear(),
      'a forged occurred_at was not discarded — server time was not stamped').toBeGreaterThan(2020)

    const grants = (forged.actor_grants ?? []) as { role: string }[]
    expect(grants.some((g) => g.role === 'worker'), 'the real worker grant was not derived').toBe(true)
    expect(grants.some((g) => g.role === 'admin'), 'the forged admin grant survived').toBe(false)
  })

  it('FINDING 1: a random-uuid action, an over-long action, and an over-long dedupe_key are all refused', async () => {
    const uuidAction = await dana.from('activity_events').insert({
      org_id: salon, module_key: 'nail-salon', action: crypto.randomUUID(),
    })
    expect(uuidAction.error, 'a random-uuid action was accepted — unbounded permanent rollup rows').not.toBeNull()

    const longAction = await dana.from('activity_events').insert({
      org_id: salon, module_key: 'nail-salon', action: 'a.' + 'x'.repeat(500),
    })
    expect(longAction.error, 'an over-long action was accepted').not.toBeNull()

    const bigDedupe = await dana.from('activity_events').insert({
      org_id: salon, module_key: 'nail-salon', action: 'bill.paid', dedupe_key: 'x'.repeat(5000),
    })
    expect(bigDedupe.error, 'an over-long dedupe_key was accepted').not.toBeNull()
  })

  it('an unknown module_key is refused, and a well-formed NEW action still needs no migration', async () => {
    const badModule = await dana.from('activity_events').insert({
      org_id: salon, module_key: 'not-a-module', action: 'bill.paid',
    })
    expect(badModule.error, 'an unknown module_key was accepted').not.toBeNull()

    // CONTROL for founder decision 1's whole "no migration needed" claim: a NEW
    // action, never used elsewhere in this suite, still inserts cleanly through
    // nothing but activity.ts's typed union plus a call site.
    const goodStillWorks = await dana.from('activity_events').insert({
      org_id: salon, module_key: 'nail-salon', action: 'walk_in.added',
    })
    expect(goodStillWorks.error, `a well-formed new action needed a migration: ${JSON.stringify(goodStillWorks.error)}`)
      .toBeNull()
  })

  it('FINDING 4: a whitespace/tab-only dedupe_key normalises to null, so BOTH rows land', async () => {
    const action = 'expense.added'
    const before = await eventsOf(danaId, action)

    await dana.from('activity_events').insert({ org_id: salon, module_key: 'nail-salon', action, dedupe_key: '\t' })
    await dana.from('activity_events').insert({ org_id: salon, module_key: 'nail-salon', action, dedupe_key: '\t' })

    const after = await eventsOf(danaId, action)
    expect(after.length, 'a tab-only dedupe_key collapsed the two rows into one — the btrim gap regressed')
      .toBe(before.length + 2)
    expect(after.slice(0, 2).every((r) => r.dedupe_key === null),
      'a tab-only dedupe_key was not normalised to null').toBe(true)
  })

  it('tenancy: a non-member cannot record activity in another org, and the derived-scope placeholder is refused by name', async () => {
    const crossOrg = await dana.from('activity_events').insert({
      org_id: orgB, module_key: 'nail-salon', action: 'bill.paid',
    })
    expect(crossOrg.error, 'dana recorded activity in an org she does not belong to').not.toBeNull()

    const placeholder = await dana.from('activity_events').insert({
      org_id: '00000000-0000-0000-0000-000000000000', module_key: 'nail-salon', action: 'bill.paid',
    })
    expect(placeholder.error, 'the DERIVED_SCOPE_PLACEHOLDER org_id was accepted').not.toBeNull()
    expect(placeholder.error?.message, 'the placeholder was refused, but not for the right reason')
      .toMatch(/placeholder/i)
  })

  it('a customer booking their own appointment is recorded (actor_grants only logged here — see the fixture below for the empty-array proof)', async () => {
    // NOTE, carried over verbatim from the probe script's own comment: every
    // seeded Demo Salon member holds SOME salon grant, including charlie (an
    // explicit `customer` role) — so this does NOT exercise the empty-array
    // path the migration's header argues at length must be legal. It only
    // proves the module's flagship action is recorded. The purpose-made fixture
    // for the empty-array case is the last test in this block.
    const action = 'appointment.booked_by_customer'
    const before = await eventsOf(charlieId, action)

    const ins = await charlie.from('activity_events').insert({ org_id: salon, module_key: 'nail-salon', action })
    expect(ins.error, `charlie could not record ${action}: ${JSON.stringify(ins.error)}`).toBeNull()

    const after = await eventsOf(charlieId, action)
    expect(after.length, 'a customer booking their own appointment was not recorded').toBe(before.length + 1)
    expect(Array.isArray(after[0]!.actor_grants), 'actor_grants is not an array').toBe(true)
  })

  it("a SCOPED grant keeps its scope_ref paired with its role, and the actor's org seat is recorded alongside it", async () => {
    const action = 'walk_in.added'
    const before = await eventsOf(graceId, action)

    const ins = await grace.from('activity_events').insert({ org_id: salon, module_key: 'nail-salon', action })
    expect(ins.error, `grace could not record ${action}: ${JSON.stringify(ins.error)}`).toBeNull()

    const after = await eventsOf(graceId, action)
    expect(after.length, "grace's activity was not recorded").toBe(before.length + 1)
    const grants = (after[0]!.actor_grants ?? []) as { role: string; scope_ref: string | null }[]
    expect(grants.length, "grace's grant was not derived at all").toBeGreaterThan(0)
    expect(grants.every((g) => 'role' in g && 'scope_ref' in g),
      'actor_grants is not shaped as {role, scope_ref} pairs').toBe(true)
    expect(grants.some((g) => g.scope_ref != null),
      "grace's SCOPED grant lost its scope_ref — flattened to a bare role name").toBe(true)
    expect(after[0]!.actor_org_role, "the actor's org seat was not recorded alongside the module grants")
      .not.toBeNull()
  })

  it('THE READ RULE: only the superadmin reads either table, at any rank', async () => {
    const ownerEvents = await owner.from('activity_events').select('id').limit(5)
    const ownerRollup = await owner.from('activity_rollup').select('user_id').limit(5)
    expect((ownerEvents.data ?? []).length,
      'CONTROL: the superadmin reads no activity events, so every negative below is vacuous').toBeGreaterThan(0)
    expect((ownerRollup.data ?? []).length,
      'CONTROL: the superadmin reads no rollup rows, so every negative below is vacuous').toBeGreaterThan(0)

    for (const [who, client] of [
      ['dana (salon worker)', dana],
      ['charlie (salon customer)', charlie],
      ['bob (another org admin)', bobFixture],
    ] as const) {
      expect((await client.from('activity_events').select('id')).data ?? [],
        `${who} can read activity_events`).toEqual([])
      expect((await client.from('activity_rollup').select('user_id')).data ?? [],
        `${who} can read activity_rollup`).toEqual([])
    }
  })

  it('dana cannot read her OWN activity either (no self-read arm was shipped)', async () => {
    expect((await eventsOf(danaId, 'appointment.booked_by_staff')).length,
      'CONTROL: dana has no recorded activity, so the negative below is vacuous').toBeGreaterThan(0)
    expect((await dana.from('activity_events').select('id').eq('user_id', danaId)).data ?? [],
      'dana can read her own activity history').toEqual([])
  })

  it('a stranger and the service role reach neither table at the privilege layer', async () => {
    const anon = createClient(url, anonKey, { auth: { persistSession: false } })
    for (const table of ['activity_events', 'activity_rollup'] as const) {
      const read = await anon.from(table).select('*').limit(1)
      expect(read.error?.code, `anon read ${table}: ${JSON.stringify(read.error)}`).toBe('42501')
    }
    const anonWrite = await anon.from('activity_events').insert({
      org_id: salon, module_key: 'nail-salon', action: 'bill.paid',
    })
    expect(anonWrite.error, 'anon could INSERT into activity_events').not.toBeNull()

    // Weak locally, for the same reason phase 1's equivalent test is: no
    // `ALTER DEFAULT PRIVILEGES FOR ROLE postgres` here, so service_role holds
    // nothing on a new table even without the migration's revoke naming it.
    // Prod is what makes this assertion strong.
    if (serviceKey) {
      const svc = createClient(url, serviceKey, { auth: { persistSession: false } })
      for (const table of ['activity_events', 'activity_rollup'] as const) {
        expect(errored(await svc.from(table).select('id').limit(1)),
          `service_role can read ${table} (weak locally; prod is what counts)`).toBe(true)
      }
    }
  })

  it('append-only: not even the superadmin may UPDATE or DELETE an event, or INSERT a rollup row directly', async () => {
    const anyRow = (await owner.from('activity_events').select('id').limit(1).single()).data
    expect(anyRow, 'CONTROL: no activity event to attempt writes against').not.toBeNull()

    expect(errored(await owner.from('activity_events').update({ action: 'bill.paid' }).eq('id', anyRow!.id)),
      'the superadmin could UPDATE an event').toBe(true)
    expect(errored(await owner.from('activity_events').delete().eq('id', anyRow!.id)),
      'the superadmin could DELETE an event').toBe(true)
    expect(errored(await owner.from('activity_rollup').insert({
      user_id: danaId, org_id: salon, module_key: 'nail-salon', action: 'x.y',
      first_observed_at: new Date().toISOString(), last_activity_at: new Date().toISOString(), observed_actions: 99,
    })), 'the superadmin could INSERT a rollup row directly').toBe(true)

    expect((await owner.from('activity_events').select('id').eq('id', anyRow!.id)).data?.length,
      'the row is gone — one of the refusals above was not a refusal').toBe(1)
  })

  it('a PostgREST upsert cannot target the partial dedupe index (42P10), and no row is written', async () => {
    const dedupeKey = `k1-${crypto.randomUUID()}` // fresh every run — must never collide with a prior run's history
    const up = await dana.from('activity_events').upsert(
      { org_id: salon, module_key: 'nail-salon', action: 'bill.created', dedupe_key: dedupeKey },
      { onConflict: 'user_id,org_id,module_key,action,dedupe_key' },
    )
    const up2 = await dana.from('activity_events').upsert(
      { org_id: salon, module_key: 'nail-salon', action: 'bill.created', dedupe_key: dedupeKey },
      { onConflict: 'user_id,org_id,module_key,action,dedupe_key' },
    )
    expect(up.error?.code, `first upsert: ${JSON.stringify(up.error)}`).toBe('42P10')
    expect(up2.error?.code, `second upsert: ${JSON.stringify(up2.error)}`).toBe('42P10')

    const dupRows = (await owner.from('activity_events').select('id').eq('dedupe_key', dedupeKey)).data ?? []
    expect(dupRows.length, 'a row was written by a refused upsert').toBe(0)
  })

  it('the pruner: exists, is security INVOKER, takes no arguments, and the 90-day window is a literal', async () => {
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const fn = (await sql`
        select p.prosecdef, p.pronargs, pg_get_functiondef(p.oid) as def
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'activity_events_prune'
      `) as unknown as { prosecdef: boolean; pronargs: number; def: string }[]
      expect(fn.length, 'CONTROL: activity_events_prune not found — the assertions below are vacuous').toBe(1)
      expect(fn[0]!.prosecdef, 'the pruner became SECURITY DEFINER').toBe(false)
      expect(fn[0]!.pronargs, 'the pruner grew a parameter — the retention window must not be caller-supplied').toBe(0)
      expect(fn[0]!.def, 'the 90-day retention window changed without a founder decision')
        .toMatch(/interval\s+'90 days'/)

      // THE 2026-08-11 FIX, asserted on BOTH functions rather than just one: the
      // first draft set lock_timeout only on the guard (which barely contends).
      // The contending statement is the rollup's own `on conflict do update`, in
      // a SEPARATE function — and a function-level SET is restored when THAT
      // function exits, so each needs its own.
      const guardFn = (await sql`
        select pg_get_functiondef(p.oid) as def from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'activity_event_guard'
      `) as unknown as { def: string }[]
      const rollupFn = (await sql`
        select pg_get_functiondef(p.oid) as def from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'activity_rollup_apply'
      `) as unknown as { def: string }[]
      expect(guardFn.length, 'CONTROL: activity_event_guard not found').toBe(1)
      expect(rollupFn.length, 'CONTROL: activity_rollup_apply not found').toBe(1)
      expect(guardFn[0]!.def, "the guard's own lock_timeout regressed").toMatch(/SET\s+lock_timeout/i)
      expect(rollupFn[0]!.def,
        "THE FIX: activity_rollup_apply lost its OWN lock_timeout — the guard's does not cover it, since a function-level SET restores on exit")
        .toMatch(/SET\s+lock_timeout/i)
    } finally {
      await sql.end()
    }
  })

  it('the pruner: postgres can execute it, authenticated/service_role/anon cannot', async () => {
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const acl = (await sql`
        select r.rolname,
               has_function_privilege(r.rolname, 'public.activity_events_prune()', 'execute') as prune,
               has_function_privilege(r.rolname, 'public.is_superadmin()', 'execute') as control
        from pg_roles r where r.rolname in ('postgres', 'authenticated', 'service_role', 'anon')
      `) as unknown as { rolname: string; prune: boolean; control: boolean }[]
      const of = (role: string) => acl.find((r) => r.rolname === role)

      expect(of('authenticated')?.control,
        'CONTROL: has_function_privilege reports false for a function that IS granted — the probe is broken')
        .toBe(true)
      expect(of('postgres')?.prune, 'the owner cannot execute the pruner — retention can never run').toBe(true)
      for (const role of ['authenticated', 'service_role', 'anon']) {
        expect(of(role)?.prune, `${role} can EXECUTE the pruner`).toBe(false)
      }
    } finally {
      await sql.end()
    }

    expect(errored(await owner.rpc('activity_events_prune')),
      'the superadmin could invoke the pruner over PostgREST').toBe(true)
    if (serviceKey) {
      const svc = createClient(url, serviceKey, { auth: { persistSession: false } })
      expect(errored(await svc.rpc('activity_events_prune')),
        'service_role could invoke the pruner over PostgREST').toBe(true)
    }
  })

  it('exactly three policies exist, none FOR ALL, and none grew a module rank arm', async () => {
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const pol = (await sql`
        select tablename, policyname, cmd, qual, with_check from pg_policies
        where schemaname = 'public' and tablename in ('activity_events', 'activity_rollup')
      `) as unknown as { tablename: string; policyname: string; cmd: string; qual: string; with_check: string }[]
      const all = (await sql`
        select count(*)::int as n from pg_policies where schemaname = 'public'
      `) as unknown as { n: number }[]
      expect(all[0]!.n,
        'CONTROL: pg_policies returned almost nothing — a missing policy would read as correctly absent')
        .toBeGreaterThan(100)

      expect(pol.length, `expected exactly three policies, got ${JSON.stringify(pol.map((p) => p.policyname))}`)
        .toBe(3)
      for (const p of pol) {
        expect(p.cmd, `${p.policyname} is not SELECT/INSERT — a FOR ALL policy's USING silently covers SELECT`)
          .toMatch(/^(SELECT|INSERT)$/)
      }
      expect(pol.every((p) => !/module_position_rank|module_scope_covers/.test(`${p.qual} ${p.with_check}`)),
        'a policy grew a module rank arm — this is the rank-0 inversion (docs/17)').toBe(true)
    } finally {
      await sql.end()
    }
  })

  it('both triggers are BOUND and enabled on activity_events, not merely defined', async () => {
    const sql = postgres(dbUrl, { prepare: false, max: 1 })
    try {
      const trg = (await sql`
        select t.tgname, t.tgenabled from pg_trigger t join pg_class c on c.oid = t.tgrelid
        where c.relname = 'activity_events' and not t.tgisinternal
      `) as unknown as { tgname: string; tgenabled: string }[]
      expect(trg.map((t) => t.tgname).sort(),
        'expected exactly the guard and rollup triggers').toEqual(['activity_events_guard', 'activity_events_rollup'])
      expect(trg.every((t) => t.tgenabled === 'O'), 'a trigger is bound but DISABLED').toBe(true)
    } finally {
      await sql.end()
    }
  })

  it('an org member with NO module_roles row for this module gets actor_grants = [] — a real answer, not a hole', async () => {
    // THE ONE CASE scripts/verify-activity-capture.mts explicitly says it
    // cannot cover — its own comment, right after its section 6: every seeded
    // Demo Salon member already holds SOME salon grant (charlie an explicit
    // `customer`, grace a SCOPED `manager`), so the empty-actor_grants path the
    // migration's header argues at length must be legal is not reachable from
    // seed data. This fixture manufactures it: bob administers Demo Org B and
    // has never held a nail-salon module_roles row at all.
    //
    // Since slice 3 an admin-added member starts PENDING and satisfies no
    // membership predicate (is_org_member() requires status = 'active'), so
    // this must ACCEPT the invite — exactly like every other fixture in this
    // file that adds an org member. `ignoreDuplicates` makes the seed step safe
    // to repeat across reruns; `acceptInviteAs` already tolerates "no pending
    // invitation" if a prior run left the seat active.
    const { error: addErr } = await owner.from('org_members')
      .upsert({ org_id: salon, user_id: bobId, role: 'member' }, { onConflict: 'org_id,user_id', ignoreDuplicates: true })
    expect(addErr, `CONTROL: could not seed bob's demo-salon membership: ${JSON.stringify(addErr)}`).toBeNull()
    await acceptInviteAs('bob@demo.local', salon)

    const action = 'walk_in.added'
    const before = await eventsOf(bobId, action)

    const ins = await bobFixture.from('activity_events').insert({ org_id: salon, module_key: 'nail-salon', action })
    expect(ins.error,
      `CONTROL: bob could not record ${action} once active — is his membership really active? ${JSON.stringify(ins.error)}`)
      .toBeNull()

    const after = await eventsOf(bobId, action)
    expect(after.length, "CONTROL: bob's insert was not recorded at all").toBe(before.length + 1)

    const row = after[0]!
    expect(row.actor_grants, 'bob holds no nail-salon module_roles row, yet actor_grants is not an EMPTY array')
      .toEqual([])
    expect(row.actor_org_role, "bob's org seat (a real, active membership) was not recorded").toBe('member')
  })
})

describe('visual messaging: a seat requires ACTIVE org membership (20260904010000)', () => {
  // THE BUG THIS PINS (pre-existing, found 2026-09-04 while designing ad-hoc
  // groups): the four vm_ access predicates gated purely on a
  // vm_conversation_members row, never on membership of the conversation's ORG.
  // So a seat alone granted reads of every layer, reaction and roster row in
  // the conversation to someone who was not in that org at all —
  // requireOrgModule() 404s them in the UI, but the UI is not the gate.
  //
  // EVE IS THE RIGHT OUTSIDER, not an arbitrary one: she shares demo-salon,
  // demo-match and demo-dating with alice, so an ordinary email lookup
  // (profiles_select_shared_org) genuinely resolves her — i.e. she is reachable
  // through the real addMember path — while being NO member of demo-visual.
  // Picking a user who shared no org with anyone would prove a weaker thing.
  //
  // THE CONTROL THAT MAKES THE NEGATIVE NON-VACUOUS IS THE SEAT ITSELF: "eve
  // reads nothing" is trivially true if her seat was never created (the insert
  // silently failing, the conversation being empty, the fixture not running).
  // So this block asserts, via service-role, that her ACTIVE seat row exists
  // AND that dana — a real demo-visual member with an identical seat — reads
  // the layer through the same policies, before asserting eve reads none.
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''

  let admin: SupabaseClient
  let eve: SupabaseClient
  let dana: SupabaseClient
  let visualOrg: string
  let conversationId: string
  let eveId: string
  let danaId: string

  beforeAll(async () => {
    if (!serviceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set — run `pnpm dev` once')
    admin = createClient(url, serviceKey, { auth: { persistSession: false } })
    eve = await signIn('eve@demo.local')
    dana = await signIn('dana@demo.local')

    visualOrg = (await admin.from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    eveId = await userIdOf('eve@demo.local')
    danaId = await userIdOf('dana@demo.local')

    // The seed deliberately creates NO conversations for demo-visual ("created
    // through the UI", seed.ts) and deletes any that exist, so this block must
    // build its own fixture rather than lean on seeded content.
    const conv = await admin
      .from('vm_conversations')
      .insert({ org_id: visualOrg, title: 'RLS fixture — seat/org gate', created_by: danaId })
      .select('id')
      .single()
    if (conv.error) throw new Error(`fixture conversation failed: ${conv.error.message}`)
    conversationId = conv.data!.id as string

    const layer = await admin.from('vm_layers').insert({
      org_id: visualOrg,
      conversation_id: conversationId,
      author_id: danaId,
      path: 'server-assigned',
      content: { image: { path: `${visualOrg}/${conversationId}/fixture.png` } },
    })
    if (layer.error) throw new Error(`fixture root layer failed: ${layer.error.message}`)

    // Identical seats for both: same role, same status. The ONLY difference
    // between dana and eve is org membership, which is precisely the variable
    // under test.
    const seats = await admin.from('vm_conversation_members').insert([
      { org_id: visualOrg, conversation_id: conversationId, user_id: danaId, role: 'participant' },
      { org_id: visualOrg, conversation_id: conversationId, user_id: eveId, role: 'participant' },
    ])
    if (seats.error) throw new Error(`fixture seats failed: ${seats.error.message}`)
  })

  afterAll(async () => {
    // Cascades layers/members/reactions. Keeps the suite re-runnable and leaves
    // demo-visual as the seed intended it (no conversations).
    if (conversationId) await admin.from('vm_conversations').delete().eq('id', conversationId)
  })

  it('CONTROL: eve really does hold an ACTIVE seat, and really is not in the org', async () => {
    const seat = await admin
      .from('vm_conversation_members')
      .select('status, role, org_id')
      .eq('conversation_id', conversationId)
      .eq('user_id', eveId)
      .maybeSingle()
    expect(seat.data, 'fixture seat for eve does not exist — every negative below would be vacuous').not.toBeNull()
    expect(seat.data!.status).toBe('active')
    // vm_sync_from_conversation derives org_id from the conversation, so this
    // also proves the seat is stamped with demo-visual, not something else.
    expect(seat.data!.org_id).toBe(visualOrg)

    const membership = await admin
      .from('org_members')
      .select('status')
      .eq('org_id', visualOrg)
      .eq('user_id', eveId)
      .maybeSingle()
    expect(membership.data, 'eve is an org member of demo-visual — she is the wrong fixture user').toBeNull()
  })

  it('CONTROL: dana, an active org member with the same seat, DOES read the conversation', async () => {
    const layers = await dana.from('vm_layers').select('id').eq('conversation_id', conversationId)
    expect(layers.error).toBeNull()
    expect(layers.data!.length, 'dana reads no layers — the fixture content or her seat is broken, not RLS')
      .toBeGreaterThan(0)

    const isMember = await dana.rpc('vm_is_conv_member', { check_conversation_id: conversationId })
    expect(isMember.data, 'vm_is_conv_member is false for a real member with a seat').toBe(true)
  })

  it('eve, holding an active seat but NOT in the org, reads no conversation content', async () => {
    const layers = await eve.from('vm_layers').select('id').eq('conversation_id', conversationId)
    expect(layers.error).toBeNull()
    expect(layers.data, 'a non-member of the org read conversation LAYERS through a bare seat').toEqual([])

    const reactions = await eve.from('vm_reactions').select('id').eq('conversation_id', conversationId)
    expect(reactions.data ?? [], 'a non-member of the org read conversation REACTIONS').toEqual([])
  })

  it('eve fails every vm_ access predicate for that conversation', async () => {
    for (const fn of ['vm_is_conv_member', 'vm_can_post', 'vm_can_moderate', 'vm_is_conv_admin']) {
      const r = await eve.rpc(fn, { check_conversation_id: conversationId })
      expect(r.error, `${fn} errored for eve: ${JSON.stringify(r.error)}`).toBeNull()
      expect(r.data, `${fn} returned TRUE for a bare seat held by a non-member of the org`).toBe(false)
    }
  })

  it('eve cannot read the roster, so she cannot enumerate who is in the conversation', async () => {
    const roster = await eve
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conversationId)
    // vm_members_select has a `user_id = auth.uid()` arm, so eve may see her
    // OWN seat row — by design (docs/03 #15's bootstrap) and harmless. What she
    // must not see is anyone else's.
    const others = (roster.data ?? []).filter((r) => r.user_id !== eveId)
    expect(others, 'a non-member of the org read OTHER peoples roster rows').toEqual([])
  })
})

// ===========================================================================
// DROP-IN BLOCK for packages/db/src/rls.test.ts — append at the END of the
// file (after the `visual messaging: a seat requires ACTIVE org membership
// (20260904010000)` describe, which is the exemplar this block copies).
//
// It reuses the file's existing module-level helpers and needs NO new imports:
//   `url`                (rls.test.ts:18)  — Supabase REST URL
//   `anonKey`            (rls.test.ts:19)  — anon key, for signIn
//   `signIn(email)`      (rls.test.ts:21)  — password sign-in -> SupabaseClient
//   `acceptInviteAs(...)`(rls.test.ts:33)  — pending -> active as the invitee
//   `createClient`, `type SupabaseClient` (rls.test.ts:5)
//   `postgres`           (rls.test.ts:6)   — raw owner connection, catalog only
//   `describe/expect/it/beforeAll/afterAll` (rls.test.ts:4)
// Every identifier it DEFINES is prefixed `seat*` so appending it cannot
// collide with anything already in that file.
// ===========================================================================

// ===========================================================================
// SEAT AUTHORITY — a module ROSTER row stops conferring authority once the
// holder's ORG MEMBERSHIP ends (20260910040000_seat_requires_org_membership)
// ===========================================================================
//
// THE GAP THIS CLOSES. docs/19-seat-authority-audit.md's closing finding:
// **no test anywhere asserts that a roster row stops conferring authority
// once org membership ends, for ANY module.** The 13 `org_members ...
// .delete()` sites already in this file are all fixture teardown. The only
// such assertion in the repo is the vm one 20260904010000 added, directly
// above. These are the first for matchmaking, speed dating, nail salon and
// classroom.
//
// WHY IT IS REACHABLE WITH NO MALICIOUS INSERT. `removeOrgMember`
// (apps/web/lib/org-members.ts:89-92) deletes exactly one `org_members` row,
// and NOTHING in the schema has a foreign key to `org_members` — so ordinary
// offboarding, or a re-invite (which leaves `status = 'pending'`), revokes org
// membership while every module roster row survives intact and keeps granting
// access, permanently. `requireOrgModule()` 404s the ex-member in the UI, but
// the UI is not the gate (docs/03 hard rule 6): each read below is issued
// straight at PostgREST with an ordinary session, which is exactly what these
// tests do.
//
// -- THE FOUR DISCIPLINES, AND WHERE EACH IS DISCHARGED ---------------------
//
// 1. THE VACUITY RULE (docs/03 "Test discipline"). "She reads nothing" is
//    trivially true of an empty table, a failed fixture insert, or a fixture
//    block that never ran. So EVERY negative below is bracketed by two
//    controls: (a) a SERVICE-ROLE count proving the target rows exist past RLS
//    — asserted again AFTER the revocation, so a negative can never be
//    satisfied by the data having vanished; and (b) the SAME read succeeding
//    for the SAME user while their membership is active.
//
// 2. THE FIXTURE'S OWN EXISTENCE. `seatRevoke()` refuses to proceed unless it
//    first reads a real `org_members` row whose status is `active`, and then
//    re-reads to confirm the orphan condition actually took. And after each
//    revocation the roster row itself is re-asserted present via service role
//    — that is the MECHANISM of the bug and, if it were absent, the denial
//    would prove nothing about the conjunct.
//
// 3. TEETH — WHAT EACH NEGATIVE DOES ON THE UN-MIGRATED DATABASE. Run this
//    block BEFORE applying 20260910040000 and every row of this table FAILS;
//    after applying it, every row passes. Nothing else in the block changes.
//
//      test                                    pre-migration (un-migrated)
//      --------------------------------------  ---------------------------
//      mm_matchmaker_can_see (delete)          mel still reads 6 mm_answers
//                                              + 3 mm_pair_scores; rpc TRUE
//      mm_matchmaker_can_see (pending)         identical — `pending` is not
//                                              `active`, and nothing checked
//      mm_groups/_group_members inline arms    mel still reads the group row
//                                              and its whole roster
//      mm_assignment_covers_me (group branch)  eve still reads the assignment
//      sd_owns_participant                     dana still reads sd_interest
//                                              and the REVEALED sd_matches
//                                              row incl. contact_shared
//      sd_in_event                             dana still reads the event and
//                                              the live round clock; rpc TRUE
//      sd_paired_with                          dana still reads charlie's
//                                              participant row
//      sd_mentors                              eve still reads her mentee's
//                                              participant row
//      sal_worker_sees_customer                dana still reads charlie's
//                                              name/phone/email/notes
//      sal_appointments_select (inline arm)    dana still reads her whole
//                                              appointment history
//      sal_appointments_update_worker (WRITE)  dana still ADVANCES a
//                                              checked_in appointment and
//                                              writes notes on it
//      sal_worker_time_off_select (inline)     dana still reads her time off
//      cls_reviews_submission                  dana still reads charlie's
//                                              submission row + file row
//      cls_submissions_storage_read (STORAGE)  dana still DOWNLOADS the
//                                              actual submission file
//      the class-level loop (8 rpcs)           all 8 return TRUE
//
//    Three tests in this block are PINS, not teeth — they pass both before and
//    after the migration, and exist so that a later "tidy-up" which gates them
//    is caught. Each says so in its own comment:
//      * `mm_assignment_covers_me`'s own-target branch stays ungated
//        (docs/19 "Adjacent but NOT this bug"; no org is in scope there).
//      * `sd_in_event` still admits a participant whose `status = 'removed'`
//        while they remain an org member — docs/19 §5, a FOUNDER DECISION
//        deliberately excluded from this migration.
//      * an ex-member still reads their OWN rows (`user_id = auth.uid()` /
//        `student_id = auth.uid()` arms) — docs/19 §6, own-data, LOW.
//
// 4. THE CI-ORDER HAZARD, which has broken CI before.
//    `.github/workflows/ci.yml` runs `pnpm --filter @platform/db test`
//    immediately before `pnpm test:e2e` on the SAME database with NO reset in
//    between — the same mechanism as the grace/`login_events` failure fixed
//    2026-08-20, which was 100% deterministic in CI and looked like a flake
//    locally. A fixture here that revokes a SEEDED user's membership and does
//    not put it back would break e2e every single run. Four layers guard it:
//      (a) `seatWithMembershipRevoked()` restores in a `finally`, so a failing
//          assertion still restores;
//      (b) every revocation is recorded in `seatTouched` BEFORE the mutation,
//          and the outer `afterAll` re-restores every recorded row;
//      (c) the restore is a SERVICE-ROLE write with an explicit
//          `status: 'active'`. This matters: since slice 3 (20260727010000) a
//          re-added member lands `pending` and satisfies no membership
//          predicate. `org_members_guard_hierarchy` forces `pending` only when
//          `auth.uid() is not null`, and the service role has no JWT — its own
//          comment says "Service role (auth.uid() null — seed/worker) is
//          untouched and sets status itself" — so an explicit `active` is
//          honoured here. (The other correct route is
//          `acceptInviteAs(email, orgId)`, rls.test.ts:33, as the invitee.)
//      (d) a final CI-ORDER GUARD test asserts the FULL `org_members` table is
//          byte-identical to the snapshot taken before this block ran. If any
//          fixture leaked, THIS suite fails and names it, instead of e2e
//          failing later somewhere unrelated.
//
// WHY THESE FIXTURE USERS. Every one is a person the real write path actually
// reaches (discipline 6 of the brief) — none is an outsider who shares nothing
// with anyone:
//   * mel@demo.local — the seed's real matchmaker in demo-match, holding the
//     two seeded `mm_matchmaker_assignments` rows over charlie and dana
//     (seed.ts:668). Offboarding a matchmaker is the exact scenario docs/19
//     names ("an ex-matchmaker keeps each assigned single's full intimate
//     questionnaire").
//   * dana@demo.local — the seed's nail-salon WORKER (the only one with a
//     `sal_worker_profiles` row and appointments), a speed-dating participant,
//     and a real peer REVIEWER of charlie's submission (seed.ts:432). She is
//     the ex-stylist / ex-reviewer of docs/19's narrative.
//   * eve@demo.local — an active demo-match and demo-dating member; used as
//     the group member and as the mentor seat.
//   * charlie@demo.local — the assigned single, the salon customer, the
//     reviewed student, the paired participant. Used as a DATA SUBJECT
//     throughout, and once as an actor to pin the own-data exception.
//   * frank@demo.local — an active demo-dating member, seated `removed`, to
//     pin docs/19 §5.
//
// WHAT IS BUILT vs REUSED. Where the seed already has the real row, it is
// reused and asserted (mm assignments, dana's worker profile + appointments +
// time off, charlie's customer row, the dana->charlie review assignment).
// Where it does not, the fixture builds it, exactly as the vm exemplar builds
// its own conversation: the matchmaking GROUP + group-target assignment
// (the seed has no group-target assignment at all, so the two inline policy
// arms are unreachable from seed data), a dedicated speed-dating EVENT with
// participants/round/pairing/interest/match (the seed's sd_interest and
// sd_matches rows are e2e artifacts, not seeded — verified: no seed.ts hit),
// two `checked_in` salon appointments (the seed has none, and `checked_in` is
// the only state the worker WRITE arm accepts), and a
// `cls_submission_files` row + a real STORAGE OBJECT (also absent from
// seed.ts — the one that exists locally is an e2e artifact).
//
// TWO THINGS DISCOVERED WHILE WRITING THIS, both worked around rather than
// fought, because both would have produced a SILENTLY vacuous fixture:
//   * `sd_pin_participant` and `sal_pin_appointment` are BEFORE UPDATE
//     triggers that `return old` when `auth.uid()` is NULL — i.e. a
//     SERVICE-ROLE update to `sd_participants` or `sal_appointments` is
//     silently DISCARDED, no error. So frank's `removed` seat is set at INSERT
//     time, and the salon WRITE test uses TWO appointments (one for the
//     control, one for the negative) instead of resetting one between them.
//   * a service-role re-add of an `org_members` row without an explicit
//     `status` lands `pending` (column default), which would leave a seeded
//     user a non-member for the whole e2e run. Hence (c) above.
// ===========================================================================

type SeatMembership = {
  org_id: string
  user_id: string
  role: string
  status: string
  invited_by: string | null
  accepted_at: string | null
}

// The MODULE-ROLE dimension (20260915010000). Deliberately a separate type from
// SeatMembership: the two revocations are different acts with different
// blast radii, and conflating them is how the second gap hid behind the first.
// scope_ref is load-bearing — classroom enrolment is a SCOPED grant and
// restoring it as global would silently widen the grant instead of putting it
// back (module_roles_identity_uniq is NULLS NOT DISTINCT over the five columns).
type SeatGrant = {
  org_id: string
  user_id: string
  module_key: string
  role: string
  scope_ref: string | null
}

describe('seat authority: a module roster row requires ACTIVE org membership (20260910040000)', () => {
  const seatServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const seatDbUrl = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

  // Service role — fixtures only, and the non-emptiness controls. Never used
  // to ASSERT access; every access assertion below goes through a real
  // signed-in user's ordinary RLS client.
  let seatAdmin: SupabaseClient

  // Real sessions.
  let seatMel: SupabaseClient // matchmaker (demo-match)
  let seatDana: SupabaseClient // salon worker / sd participant / peer reviewer
  let seatEve: SupabaseClient // group member (demo-match) / mentor (demo-dating)
  let seatCharlie: SupabaseClient // assigned single / customer / student
  let seatFrank: SupabaseClient // demo-dating member, seated `removed`
  let seatBob: SupabaseClient // demo-b admin — NEVER a demo-match member (docs/19 §1 outsider)

  // Orgs.
  let seatOrgA = '' // demo-a       (classroom)
  let seatOrgMatch = '' // demo-match   (matchmaking)
  let seatOrgDating = '' // demo-dating  (speed dating)
  let seatOrgSalon = '' // demo-salon   (nail salon)

  // Users.
  let seatMelId = ''
  let seatDanaId = ''
  let seatEveId = ''
  let seatCharlieId = ''
  let seatFrankId = ''
  let seatAliceId = ''
  let seatBobId = ''

  // Matchmaking fixture.
  let seatMmGroupId = ''
  let seatMmGroupAssignmentId = ''
  let seatMmCharlieAssignmentId = '' // SEEDED (mel -> charlie, individual)

  // Speed-dating fixture.
  let seatSdEventId = ''
  let seatSdRoundId = ''
  let seatSdPartCharlie = ''
  let seatSdPartDana = ''
  let seatSdPartEveMentor = ''
  let seatSdPartFrankRemoved = ''
  let seatSdInterestDanaId = ''
  let seatSdMatchId = ''

  // Nail-salon fixture.
  let seatSalLocationId = '' // SEEDED (Downtown)
  let seatSalCustomerId = '' // SEEDED (charlie)
  let seatSalWorkerProfileId = '' // SEEDED (dana)
  let seatSalTimeOffId = '' // SEEDED
  let seatSalApptControlId = '' // fixture, checked_in -> used by the CONTROL update
  let seatSalApptNegativeId = '' // fixture, checked_in -> used by the NEGATIVE update
  // A THIRD appointment, for the ROLE-dimension negative (20260915010000). It
  // gets its own row for the same reason the org-dimension negative does: if
  // the write ever DOES land (i.e. the migration is missing), the row is
  // consumed, and sharing it would make the other test pass vacuously against
  // an already-`in_progress` row on the next run.
  let seatSalApptRoleNegativeId = ''

  // Classroom fixture.
  let seatClsClassId = ''
  let seatClsSubmissionId = '' // SEEDED (charlie's Homework 0 submission)
  let seatClsReviewAssignmentId = '' // SEEDED (dana reviews it)
  let seatClsFileRowId = ''
  let seatClsStoragePath = ''
  const seatClsFileName = 'rls-fixture-seat-authority.txt'
  const seatClsFileBody = 'seat-authority RLS fixture — deleted in afterAll'

  // Every membership this block touches, snapshotted BEFORE it is mutated.
  const seatTouched = new Map<string, SeatMembership>()
  // The whole org_members table as it stood before this block ran. The
  // CI-ORDER GUARD at the end compares against it exactly.
  let seatMembersBaseline: string[] = []

  // Same two structures for the MODULE-ROLE dimension (20260915010000). A
  // leaked grant revocation is every bit as destructive to the downstream e2e
  // run as a leaked membership one — it would silently un-enrol a demo student
  // or un-badge the demo stylist — so it gets the same snapshot/restore/guard
  // treatment rather than a best-effort teardown.
  const seatTouchedGrants = new Map<string, SeatGrant>()
  let seatGrantsBaseline: string[] = []
  // Grants removed WITH a deleted seat (20261204030000), keyed by seatKey.
  const seatDroppedGrants = new Map<string, SeatGrant[]>()

  const seatKey = (orgId: string, userId: string) => `${orgId}|${userId}`
  const seatGrantKey = (g: { org_id: string; user_id: string; module_key: string; role: string }) =>
    `${g.org_id}|${g.user_id}|${g.module_key}|${g.role}`

  async function seatReadMembership(orgId: string, userId: string): Promise<SeatMembership | null> {
    const r = await seatAdmin
      .from('org_members')
      .select('org_id, user_id, role, status, invited_by, accepted_at')
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .maybeSingle()
    expect(r.error, `service-role read of org_members failed: ${JSON.stringify(r.error)}`).toBeNull()
    return (r.data as SeatMembership | null) ?? null
  }

  async function seatSnapshotMembers(): Promise<string[]> {
    const r = await seatAdmin.from('org_members').select('org_id, user_id, role, status')
    expect(r.error, `service-role snapshot of org_members failed: ${JSON.stringify(r.error)}`).toBeNull()
    return (r.data ?? [])
      .map((m) => `${m.org_id}|${m.user_id}|${m.role}|${m.status}`)
      .sort()
  }

  // DISCIPLINE 2: refuses to create the orphan condition unless a real ACTIVE
  // membership is there to revoke, and re-reads to prove the revocation took.
  // Seed state is `all active` with zero orphaned seats, so the orphan
  // condition has to be manufactured here — it is never lying around.
  async function seatRevoke(
    orgId: string,
    userId: string,
    mode: 'delete' | 'pending',
    label: string,
  ): Promise<SeatMembership> {
    const before = await seatReadMembership(orgId, userId)
    expect(
      before,
      `CONTROL: ${label} has no org_members row to revoke — the negatives below would be vacuous`,
    ).not.toBeNull()
    expect(before!.status, `CONTROL: ${label}'s membership is not 'active' before revocation`).toBe('active')

    seatTouched.set(seatKey(orgId, userId), before!)

    if (mode === 'delete') {
      // Ordinary offboarding: exactly what removeOrgMember() does. Since
      // 20261204030000 (founder 2026-12-04, option A) the seat's DELETE also
      // removes the person's module_roles in that org, so snapshot them here
      // and put them back in seatRestore — otherwise every later test (and
      // the downstream e2e run) loses the demo users' grants.
      const g = await seatAdmin
        .from('module_roles')
        .select('org_id, user_id, module_key, role, scope_ref')
        .eq('org_id', orgId)
        .eq('user_id', userId)
      expect(g.error, `service-role read of ${label}'s grants failed: ${JSON.stringify(g.error)}`).toBeNull()
      seatDroppedGrants.set(seatKey(orgId, userId), (g.data ?? []) as SeatGrant[])

      const del = await seatAdmin.from('org_members').delete().eq('org_id', orgId).eq('user_id', userId)
      expect(del.error, `fixture could not delete ${label}'s membership: ${JSON.stringify(del.error)}`).toBeNull()
      expect(
        await seatReadMembership(orgId, userId),
        `${label}'s org_members row survived the fixture delete — the orphan condition was never created`,
      ).toBeNull()
      const left = await seatAdmin.from('module_roles').select('role').eq('org_id', orgId).eq('user_id', userId)
      expect(left.data?.length, `option A: ${label}'s module_roles in that org should be gone with the seat`).toBe(0)
      // ...then RE-CREATE the "grant without an active seat" state these tests
      // exist to prove harmless (review 2026-12-04): a grant can still lack a
      // seat (an org admin's grant to a pending invitee; rows from before
      // 20261204030000), so the org-membership conjunct of every seat predicate
      // must still be what refuses — not the missing role.
      const dropped = seatDroppedGrants.get(seatKey(orgId, userId)) ?? []
      if (dropped.length > 0) {
        const re = await seatAdmin.from('module_roles').insert(dropped)
        expect(re.error, `fixture could not re-create ${label}'s seatless grants: ${JSON.stringify(re.error)}`).toBeNull()
      }
    } else {
      // Re-invite: the row stays, status drops to 'pending'. is_org_member()
      // requires status = 'active', so this must deny exactly like a delete —
      // and a delete-only test would miss it entirely.
      const up = await seatAdmin
        .from('org_members')
        .update({ status: 'pending', accepted_at: null })
        .eq('org_id', orgId)
        .eq('user_id', userId)
      expect(up.error, `fixture could not downgrade ${label} to pending: ${JSON.stringify(up.error)}`).toBeNull()
      const after = await seatReadMembership(orgId, userId)
      expect(
        after?.status,
        `${label}'s membership is not 'pending' after the fixture downgrade — the orphan condition was never created`,
      ).toBe('pending')
    }
    return before!
  }

  async function seatRestore(snap: SeatMembership) {
    // Explicit status:'active' — see discipline 4(c). Without it the row lands
    // 'pending' (column default) and the user stays a non-member for the whole
    // downstream e2e run.
    const res = await seatAdmin.from('org_members').upsert(
      {
        org_id: snap.org_id,
        user_id: snap.user_id,
        role: snap.role,
        status: 'active',
        invited_by: snap.invited_by,
        accepted_at: snap.accepted_at ?? new Date().toISOString(),
      },
      { onConflict: 'org_id,user_id' },
    )
    expect(
      res.error,
      `RESTORE FAILED for ${snap.user_id} in ${snap.org_id} — CI runs e2e on this same database with no reset: ${JSON.stringify(res.error)}`,
    ).toBeNull()
    const back = await seatReadMembership(snap.org_id, snap.user_id)
    expect(back?.status, `RESTORE left ${snap.user_id} non-active in ${snap.org_id}`).toBe('active')
    // Grants the seat's DELETE removed (20261204030000), restored exactly —
    // scope_ref included, for the reason seatRestoreRole gives.
    const dropped = seatDroppedGrants.get(seatKey(snap.org_id, snap.user_id)) ?? []
    if (dropped.length > 0) {
      // Upsert (the identity index is NULLS NOT DISTINCT): the grants were
      // re-created inside the revoke window, but a test body may have removed one.
      const ins = await seatAdmin.from('module_roles').upsert(
        dropped.map((d) => ({ org_id: d.org_id, user_id: d.user_id, module_key: d.module_key, role: d.role, scope_ref: d.scope_ref })),
        { onConflict: 'org_id,user_id,module_key,role,scope_ref', ignoreDuplicates: true },
      )
      expect(ins.error, `GRANT RESTORE after seat restore FAILED for ${snap.user_id}: ${JSON.stringify(ins.error)}`).toBeNull()
    }
    seatDroppedGrants.delete(seatKey(snap.org_id, snap.user_id))
    seatTouched.delete(seatKey(snap.org_id, snap.user_id))
  }

  async function seatWithMembershipRevoked(
    orgId: string,
    userId: string,
    mode: 'delete' | 'pending',
    label: string,
    body: () => Promise<void>,
  ) {
    const snap = await seatRevoke(orgId, userId, mode, label)
    try {
      await body()
    } finally {
      await seatRestore(snap)
    }
  }

  // ---- MODULE-ROLE dimension helpers (20260915010000) --------------------
  async function seatSnapshotGrants(): Promise<string[]> {
    const r = await seatAdmin.from('module_roles').select('org_id, user_id, module_key, role, scope_ref')
    expect(r.error, `service-role snapshot of module_roles failed: ${JSON.stringify(r.error)}`).toBeNull()
    return (r.data ?? [])
      .map((g) => `${g.org_id}|${g.user_id}|${g.module_key}|${g.role}|${g.scope_ref ?? 'GLOBAL'}`)
      .sort()
  }

  async function seatReadGrant(
    orgId: string,
    userId: string,
    moduleKey: string,
    role: string,
  ): Promise<SeatGrant | null> {
    const r = await seatAdmin
      .from('module_roles')
      .select('org_id, user_id, module_key, role, scope_ref')
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .eq('module_key', moduleKey)
      .eq('role', role)
      .maybeSingle()
    expect(r.error, `service-role read of module_roles failed: ${JSON.stringify(r.error)}`).toBeNull()
    return (r.data as SeatGrant | null) ?? null
  }

  // Refuses to manufacture the condition unless a real grant is there to
  // revoke — the same discipline the membership helper uses, for the same
  // reason: every negative below would otherwise pass vacuously.
  async function seatRevokeRole(
    orgId: string,
    userId: string,
    moduleKey: string,
    role: string,
    label: string,
  ): Promise<SeatGrant> {
    const before = await seatReadGrant(orgId, userId, moduleKey, role)
    expect(
      before,
      `CONTROL: ${label} holds no ${moduleKey}/${role} grant to revoke — the negatives below would be vacuous`,
    ).not.toBeNull()

    seatTouchedGrants.set(seatGrantKey(before!), before!)

    // The service role bypasses module_roles_guard_hierarchy's rank rules
    // (auth.uid() is null for it — verified in the live function body), and
    // none of the roles revoked here is a director, so
    // module_roles_guard_last_director does not fire either.
    const del = await seatAdmin
      .from('module_roles')
      .delete()
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .eq('module_key', moduleKey)
      .eq('role', role)
    expect(del.error, `fixture could not revoke ${label}'s ${moduleKey}/${role} grant: ${JSON.stringify(del.error)}`)
      .toBeNull()
    expect(
      await seatReadGrant(orgId, userId, moduleKey, role),
      `${label}'s ${moduleKey}/${role} grant survived the fixture delete — the condition was never created`,
    ).toBeNull()
    return before!
  }

  async function seatRestoreRole(snap: SeatGrant) {
    // scope_ref is restored EXACTLY as snapshotted. Restoring a scoped grant
    // as global would look like a successful restore and silently widen a demo
    // student's enrolment to every class in the org.
    const res = await seatAdmin.from('module_roles').insert({
      org_id: snap.org_id,
      user_id: snap.user_id,
      module_key: snap.module_key,
      role: snap.role,
      scope_ref: snap.scope_ref,
    })
    expect(
      res.error,
      `GRANT RESTORE FAILED for ${snap.user_id} (${snap.module_key}/${snap.role}) — CI runs e2e on this same database with no reset: ${JSON.stringify(res.error)}`,
    ).toBeNull()
    const back = await seatReadGrant(snap.org_id, snap.user_id, snap.module_key, snap.role)
    expect(back, `GRANT RESTORE left ${snap.user_id} without their ${snap.module_key}/${snap.role} grant`).not.toBeNull()
    expect(
      back!.scope_ref ?? 'GLOBAL',
      `GRANT RESTORE changed the SCOPE of ${snap.user_id}'s ${snap.module_key}/${snap.role} grant`,
    ).toBe(snap.scope_ref ?? 'GLOBAL')
    seatTouchedGrants.delete(seatGrantKey(snap))
  }

  async function seatWithModuleRoleRevoked(
    orgId: string,
    userId: string,
    moduleKey: string,
    role: string,
    label: string,
    body: () => Promise<void>,
  ) {
    const snap = await seatRevokeRole(orgId, userId, moduleKey, role, label)
    try {
      await body()
    } finally {
      await seatRestoreRole(snap)
    }
  }

  // The assertion that makes every test below a ROLE-dimension test and not an
  // accidental re-run of the org-dimension ones: org membership must still be
  // ACTIVE while the role is gone. Without this, a passing negative could just
  // be 20260910040000 working.
  async function seatExpectStillOrgMember(orgId: string, userId: string, label: string) {
    const m = await seatReadMembership(orgId, userId)
    expect(
      m?.status,
      `${label} is not an ACTIVE org member during a ROLE-only revocation — this test would then be proving the ORG dimension, not the role one`,
    ).toBe('active')
  }

  const seatOrgId = async (slug: string) => {
    const r = await seatAdmin.from('orgs').select('id').eq('slug', slug).single()
    if (r.error) throw new Error(`fixture could not resolve org ${slug}: ${r.error.message}`)
    return r.data!.id as string
  }
  const seatUserId = async (email: string) => {
    // Resolved through the owner connection since the email slice: no api role
    // can map an address to a user id any more, which is the point.
    const r = { data: { user_id: await userIdOf(email) }, error: null as { message: string } | null }
    if (r.error) throw new Error(`fixture could not resolve user ${email}: ${r.error.message}`)
    return r.data!.user_id as string
  }
  const seatInsert = async (table: string, row: Record<string, unknown>, what: string) => {
    const r = await seatAdmin.from(table).insert(row).select('id').single()
    if (r.error) throw new Error(`fixture ${what} failed: ${r.error.message}`)
    return r.data!.id as string
  }

  beforeAll(async () => {
    if (!seatServiceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set — run `pnpm dev` once')
    seatAdmin = createClient(url, seatServiceKey, { auth: { persistSession: false } })

    seatMel = await signIn('mel@demo.local')
    seatDana = await signIn('dana@demo.local')
    seatEve = await signIn('eve@demo.local')
    seatCharlie = await signIn('charlie@demo.local')
    seatFrank = await signIn('frank@demo.local')
    seatBob = await signIn('bob@demo.local')

    seatMembersBaseline = await seatSnapshotMembers()
    seatGrantsBaseline = await seatSnapshotGrants()

    seatOrgA = await seatOrgId('demo-a')
    seatOrgMatch = await seatOrgId('demo-match')
    seatOrgDating = await seatOrgId('demo-dating')
    seatOrgSalon = await seatOrgId('demo-salon')

    seatMelId = await seatUserId('mel@demo.local')
    seatDanaId = await seatUserId('dana@demo.local')
    seatEveId = await seatUserId('eve@demo.local')
    seatCharlieId = await seatUserId('charlie@demo.local')
    seatFrankId = await seatUserId('frank@demo.local')
    seatAliceId = await seatUserId('alice@demo.local')
    seatBobId = await seatUserId('bob@demo.local')

    // ---- MATCHMAKING ------------------------------------------------------
    // The seeded individual assignment (mel -> charlie) is REUSED, not
    // rebuilt: it is the production row, minted by assignMatchmaker().
    {
      const a = await seatAdmin
        .from('mm_matchmaker_assignments')
        .select('id')
        .eq('org_id', seatOrgMatch)
        .eq('matchmaker_id', seatMelId)
        .eq('target_user_id', seatCharlieId)
        .maybeSingle()
      if (a.error || !a.data) {
        throw new Error(`fixture could not find the seeded mel->charlie assignment: ${a.error?.message ?? 'no row'}`)
      }
      seatMmCharlieAssignmentId = a.data.id as string
    }

    // The seed has NO group-target assignment, so mm_groups_select_assigned
    // and mm_group_members_select_assigned — the two INLINE arms, which no
    // function change can reach — are unreachable from seed data. Build one.
    // org_id on mm_group_members is overwritten by mm_sync_from_group (and on
    // the assignment by mm_sync_assignment_org), so what is passed here is a
    // placeholder the trigger replaces with the group's own org.
    seatMmGroupId = await seatInsert(
      'mm_groups',
      { org_id: seatOrgMatch, name: 'RLS fixture — seat/org gate' },
      'matchmaking group',
    )
    await seatInsert(
      'mm_group_members',
      { org_id: seatOrgMatch, group_id: seatMmGroupId, user_id: seatEveId },
      'matchmaking group member (eve)',
    )
    seatMmGroupAssignmentId = await seatInsert(
      'mm_matchmaker_assignments',
      {
        org_id: seatOrgMatch,
        matchmaker_id: seatMelId,
        target_type: 'group',
        target_group_id: seatMmGroupId,
      },
      'matchmaking group-target assignment',
    )

    // ---- SPEED DATING -----------------------------------------------------
    // A DEDICATED event, for two reasons. (1) The seed creates no sd_interest
    // or sd_matches rows at all (verified against seed.ts), so the
    // sd_owns_participant surface does not exist without one. (2) state is
    // deliberately 'draft': sd_events_select's third arm is
    // `sd_is_participant(org_id) AND state in ('open','running','complete',
    // 'cancelled')`, so a 'draft' event makes sd_events readable through
    // sd_in_event and NOTHING ELSE. That matters for the CONTROL, not the
    // negative — sd_is_participant resolves through has_module_role, which has
    // required active membership since 20260727010000, so it would collapse
    // alongside sd_in_event and a passing control could not be attributed to
    // the predicate under test.
    seatSdEventId = await seatInsert(
      'sd_events',
      {
        org_id: seatOrgDating,
        name: 'RLS fixture — seat/org gate',
        state: 'draft',
        created_by: seatAliceId,
      },
      'speed-dating event',
    )
    seatSdPartCharlie = await seatInsert(
      'sd_participants',
      // allows_mentor: eve's mentor seat below points at charlie, and since
      // 20261017020000 a mentee pointer requires the mentee's consent.
      { org_id: seatOrgDating, event_id: seatSdEventId, user_id: seatCharlieId, seat_type: 'participant', status: 'registered', allows_mentor: true },
      'sd participant (charlie)',
    )
    seatSdPartDana = await seatInsert(
      'sd_participants',
      { org_id: seatOrgDating, event_id: seatSdEventId, user_id: seatDanaId, seat_type: 'participant', status: 'registered' },
      'sd participant (dana)',
    )
    seatSdPartEveMentor = await seatInsert(
      'sd_participants',
      {
        org_id: seatOrgDating,
        event_id: seatSdEventId,
        user_id: seatEveId,
        seat_type: 'mentor',
        status: 'registered',
        mentee_participant_id: seatSdPartCharlie,
      },
      'sd mentor seat (eve, mentoring charlie)',
    )
    // status is set at INSERT because sd_pin_participant is a BEFORE UPDATE
    // trigger that returns OLD when auth.uid() is null — a service-role UPDATE
    // of this column is silently discarded with no error.
    seatSdPartFrankRemoved = await seatInsert(
      'sd_participants',
      { org_id: seatOrgDating, event_id: seatSdEventId, user_id: seatFrankId, seat_type: 'participant', status: 'removed' },
      'sd participant (frank, seated removed for the docs/19 §5 pin)',
    )
    seatSdRoundId = await seatInsert(
      'sd_rounds',
      { org_id: seatOrgDating, event_id: seatSdEventId, round_number: 1 },
      'sd round',
    )
    await seatInsert(
      'sd_pairings',
      {
        org_id: seatOrgDating,
        event_id: seatSdEventId,
        round_id: seatSdRoundId,
        participant_a_id: seatSdPartDana,
        participant_b_id: seatSdPartCharlie,
      },
      'sd pairing (dana <-> charlie)',
    )
    // Two one-way interests, inserted separately so sd_sync_mutual_match sees
    // the first when the second lands and mints the sd_matches row itself —
    // the real path, not a hand-built match row.
    seatSdInterestDanaId = await seatInsert(
      'sd_interest',
      {
        org_id: seatOrgDating,
        event_id: seatSdEventId,
        rater_participant_id: seatSdPartDana,
        target_participant_id: seatSdPartCharlie,
        verdict: 'interested',
      },
      'sd interest (dana -> charlie)',
    )
    await seatInsert(
      'sd_interest',
      {
        org_id: seatOrgDating,
        event_id: seatSdEventId,
        rater_participant_id: seatSdPartCharlie,
        target_participant_id: seatSdPartDana,
        verdict: 'interested',
      },
      'sd interest (charlie -> dana)',
    )
    {
      const m = await seatAdmin.from('sd_matches').select('id').eq('event_id', seatSdEventId).maybeSingle()
      if (m.error || !m.data) {
        throw new Error(`fixture: sd_sync_mutual_match did not mint a match: ${m.error?.message ?? 'no row'}`)
      }
      seatSdMatchId = m.data.id as string
      // sd_matches_select only exposes a match to its participants once
      // `revealed`; contact_shared is the payload docs/19 calls out as the
      // real exposure ("their revealed matches and the contact details
      // attached to them").
      const rev = await seatAdmin
        .from('sd_matches')
        .update({
          revealed: true,
          matched_at: new Date().toISOString(),
          contact_shared: { email: 'charlie@demo.local', phone: '555-0101' },
        })
        .eq('id', seatSdMatchId)
      if (rev.error) throw new Error(`fixture could not reveal the match: ${rev.error.message}`)
    }

    // ---- NAIL SALON -------------------------------------------------------
    // All three seeded rows are REUSED (charlie's customer record, dana's
    // worker profile, her time off). Only the two `checked_in` appointments
    // are new: the seed has none, and `checked_in` is the only state
    // sal_appointments_update_worker's USING clause accepts.
    {
      const loc = await seatAdmin
        .from('sal_locations')
        .select('id')
        .eq('org_id', seatOrgSalon)
        .eq('name', 'Downtown')
        .single()
      if (loc.error) throw new Error(`fixture could not resolve the Downtown location: ${loc.error.message}`)
      seatSalLocationId = loc.data!.id as string
      const locationId = seatSalLocationId

      const svc = await seatAdmin
        .from('sal_services')
        .select('id')
        .eq('location_id', locationId)
        .eq('name', 'Manicure')
        .single()
      if (svc.error) throw new Error(`fixture could not resolve the Manicure service: ${svc.error.message}`)

      const cust = await seatAdmin
        .from('sal_customers')
        .select('id')
        .eq('org_id', seatOrgSalon)
        .eq('user_id', seatCharlieId)
        .single()
      if (cust.error) throw new Error(`fixture could not resolve charlie's customer row: ${cust.error.message}`)
      seatSalCustomerId = cust.data!.id as string

      const wp = await seatAdmin
        .from('sal_worker_profiles')
        .select('id')
        .eq('org_id', seatOrgSalon)
        .eq('user_id', seatDanaId)
        .single()
      if (wp.error) throw new Error(`fixture could not resolve dana's worker profile: ${wp.error.message}`)
      seatSalWorkerProfileId = wp.data!.id as string

      const to = await seatAdmin
        .from('sal_worker_time_off')
        .select('id')
        .eq('worker_profile_id', seatSalWorkerProfileId)
        .limit(1)
        .maybeSingle()
      if (to.error || !to.data) {
        throw new Error(`fixture could not find dana's seeded time-off row: ${to.error?.message ?? 'no row'}`)
      }
      seatSalTimeOffId = to.data.id as string

      // org_id is overwritten by sal_appointments_before_write from the
      // location; that trigger also validates service/customer/worker against
      // the location, so a bad fixture RAISES rather than inserting garbage.
      const mkAppt = (offsetHours: number) => ({
        org_id: seatOrgSalon,
        location_id: locationId,
        service_id: svc.data!.id as string,
        customer_id: seatSalCustomerId,
        worker_id: seatDanaId,
        scheduled_start: new Date(Date.now() + offsetHours * 3600_000).toISOString(),
        scheduled_end: new Date(Date.now() + (offsetHours + 1) * 3600_000).toISOString(),
        state: 'checked_in',
      })
      seatSalApptControlId = await seatInsert('sal_appointments', mkAppt(48), 'salon appointment (control)')
      seatSalApptNegativeId = await seatInsert('sal_appointments', mkAppt(52), 'salon appointment (negative)')
      seatSalApptRoleNegativeId = await seatInsert(
        'sal_appointments',
        mkAppt(56),
        'salon appointment (role-dimension negative)',
      )
    }

    // ---- CLASSROOM --------------------------------------------------------
    // The review assignment is the SEEDED one (seed.ts:432, "dana reviews
    // charlie's"). What the seed does NOT create is a submission FILE or a
    // storage object — so the storage arm, which is the worst of this item's
    // exposure, has to be built here.
    {
      const klass = await seatAdmin
        .from('cls_classes')
        .select('id')
        .eq('org_id', seatOrgA)
        .eq('name', 'Statistics 101 — Fall')
        .single()
      if (klass.error) throw new Error(`fixture could not resolve the Statistics 101 class: ${klass.error.message}`)
      seatClsClassId = klass.data!.id as string

      const ra = await seatAdmin
        .from('cls_review_assignments')
        .select('id, submission_id')
        .eq('org_id', seatOrgA)
        .eq('class_id', seatClsClassId)
        .eq('reviewer_id', seatDanaId)
        .limit(1)
        .maybeSingle()
      if (ra.error || !ra.data) {
        throw new Error(`fixture could not find the seeded dana review assignment: ${ra.error?.message ?? 'no row'}`)
      }
      seatClsReviewAssignmentId = ra.data.id as string
      seatClsSubmissionId = ra.data.submission_id as string

      // The submission under review must belong to SOMEONE ELSE, or the whole
      // test measures the ungated `student_id = auth.uid()` arm instead of
      // cls_reviews_submission.
      const sub = await seatAdmin
        .from('cls_submissions')
        .select('student_id')
        .eq('id', seatClsSubmissionId)
        .single()
      if (sub.error) throw new Error(`fixture could not read the reviewed submission: ${sub.error.message}`)
      if (sub.data!.student_id === seatDanaId) {
        throw new Error('fixture: the seeded review assignment points at dana OWN submission — pick another')
      }

      // cls_submissions_storage_read keys on foldername(name)[3] = submission
      // id and [1] = org id, so the path shape is load-bearing.
      seatClsStoragePath = `${seatOrgA}/${seatClsClassId}/${seatClsSubmissionId}/${seatClsFileName}`
      const up = await seatAdmin.storage
        .from('cls-submissions')
        .upload(seatClsStoragePath, seatClsFileBody, { contentType: 'text/plain', upsert: true })
      if (up.error) throw new Error(`fixture storage upload failed: ${up.error.message}`)

      // org_id/class_id are overwritten by cls_sync_from_submission.
      seatClsFileRowId = await seatInsert(
        'cls_submission_files',
        {
          org_id: seatOrgA,
          submission_id: seatClsSubmissionId,
          class_id: seatClsClassId,
          file_name: seatClsFileName,
          storage_path: seatClsStoragePath,
          size_bytes: seatClsFileBody.length,
        },
        'classroom submission file row',
      )
    }
  })

  afterAll(async () => {
    // Layer (b) of discipline 4: whatever a failed test left revoked, put back
    // FIRST — before anything that could itself throw.
    for (const snap of [...seatTouched.values()]) {
      try {
        await seatRestore(snap)
      } catch {
        // seatRestore already asserted; the CI-ORDER GUARD test reports it.
      }
    }

    // Same belt-and-braces for module-role grants (20260915010000).
    for (const snap of [...seatTouchedGrants.values()]) {
      try {
        await seatRestoreRole(snap)
      } catch {
        // seatRestoreRole already asserted; the CI-ORDER GUARD test reports it.
      }
    }

    if (seatClsFileRowId) await seatAdmin.from('cls_submission_files').delete().eq('id', seatClsFileRowId)
    if (seatClsStoragePath) await seatAdmin.storage.from('cls-submissions').remove([seatClsStoragePath])

    for (const id of [seatSalApptControlId, seatSalApptNegativeId, seatSalApptRoleNegativeId]) {
      if (id) await seatAdmin.from('sal_appointments').delete().eq('id', id)
    }

    if (seatSdEventId) {
      // Cascades participants / rounds / pairings / interest / matches (same
      // teardown the existing slice-5 block uses, rls.test.ts:1156). The
      // module_scope_nodes row sd_create_event_node minted is removed after
      // the event, since sd_events.scope_node_id references it.
      const node = await seatAdmin.from('sd_events').select('scope_node_id').eq('id', seatSdEventId).maybeSingle()
      await seatAdmin.from('sd_events').delete().eq('id', seatSdEventId)
      const nodeId = node.data?.scope_node_id as string | null | undefined
      if (nodeId) await seatAdmin.from('module_scope_nodes').delete().eq('id', nodeId)
    }

    if (seatMmGroupAssignmentId) {
      await seatAdmin.from('mm_matchmaker_assignments').delete().eq('id', seatMmGroupAssignmentId)
    }
    // Cascades mm_group_members.
    if (seatMmGroupId) await seatAdmin.from('mm_groups').delete().eq('id', seatMmGroupId)
  })

  // =========================================================================
  // CONTROL BLOCK — the migration, and every fixture, before anything is read
  // =========================================================================
  describe('CONTROL: the premise', () => {
    it('the migration under test is actually applied (and names itself if not)', async () => {
      // Read from the LIVE CATALOG, never from the migration file: docs/19's
      // own method note — a function can be silently cured (or, here, left
      // uncured) independently of any single file, and cls_is_class_member is
      // the worked example of a single-migration grep producing a false
      // positive.
      //
      // PRE-MIGRATION this test FAILS and lists the un-gated predicates by
      // name, which is the fastest possible explanation of why every negative
      // below also failed. It is the block's teeth, made legible.
      const sql = postgres(seatDbUrl, { prepare: false, max: 1 })
      try {
        const targets = [
          'mm_matchmaker_can_see',
          'mm_assignment_covers_me',
          'sd_owns_participant',
          'sd_in_event',
          'sd_paired_with',
          'sd_mentors',
          'sal_worker_sees_customer',
          'cls_reviews_submission',
        ]
        const fns = await sql<{ proname: string; gated: boolean }[]>`
          select p.proname::text as proname,
                 pg_get_functiondef(p.oid) ilike '%is_org_member%' as gated
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname::text = any(${targets})
        `
        // Non-emptiness control for the catalog read itself: a query that
        // returned nothing would make the `gated` check vacuously true.
        expect(fns.map((f) => f.proname).sort(), 'the catalog read found the wrong set of functions').toEqual(
          [...targets].sort(),
        )
        expect(
          fns.filter((f) => !f.gated).map((f) => f.proname),
          'these predicates do NOT call is_org_member — 20260910040000 is not applied, so every negative in this block will fail',
        ).toEqual([])

        const arms = [
          'mm_groups_select_assigned',
          'mm_group_members_select_assigned',
          'sal_appointments_select',
          'sal_appointments_update_worker',
          'sal_worker_time_off_select',
        ]
        const policies = await sql<{ policyname: string; gated: boolean }[]>`
          select policyname::text as policyname,
                 (coalesce(qual, '') || ' ' || coalesce(with_check, '')) ilike '%is_org_member%' as gated
          from pg_policies
          where schemaname = 'public' and policyname::text = any(${arms})
        `
        expect(policies.length, 'the five inline policy arms were not all found').toBe(5)
        expect(
          policies.filter((p) => !p.gated).map((p) => p.policyname),
          'these policy arms do NOT call is_org_member — no function change reaches them, so they need their own fix',
        ).toEqual([])
      } finally {
        await sql.end()
      }
    })

    it('CONTROL: every roster seat this block relies on really exists, and every holder is an active org member', async () => {
      // DISCIPLINE 2, in one place. If any of this is false, every negative
      // below is measuring nothing.
      const seats: [string, string, Record<string, string>][] = [
        ['mm_matchmaker_assignments', 'mel -> charlie (seeded)', { id: seatMmCharlieAssignmentId }],
        ['mm_matchmaker_assignments', 'mel -> fixture group', { id: seatMmGroupAssignmentId }],
        ['mm_group_members', 'eve in the fixture group', { group_id: seatMmGroupId, user_id: seatEveId }],
        ['sd_participants', 'dana in the fixture event', { id: seatSdPartDana }],
        ['sd_participants', 'eve mentor seat', { id: seatSdPartEveMentor }],
        ['sd_participants', 'frank removed seat', { id: seatSdPartFrankRemoved }],
        ['sal_appointments', 'dana worker seat (negative)', { id: seatSalApptNegativeId }],
        ['sal_worker_profiles', 'dana worker profile (seeded)', { id: seatSalWorkerProfileId }],
        ['cls_review_assignments', 'dana reviews charlie (seeded)', { id: seatClsReviewAssignmentId }],
      ]
      for (const [table, label, filter] of seats) {
        let q = seatAdmin.from(table).select('org_id')
        for (const [col, val] of Object.entries(filter)) q = q.eq(col, val)
        const r = await q
        expect(r.error, `service-role read of ${table} failed: ${JSON.stringify(r.error)}`).toBeNull()
        expect(r.data?.length, `fixture seat missing: ${table} / ${label}`).toBe(1)
      }

      // And the org_id each seat carries is trigger-stamped from its parent
      // (docs/03 #10), which is why the migration can test <roster>.org_id
      // without joining the parent. Proving it here means the conjunct is
      // reading the org we think it is.
      const stamped: [string, string, string][] = [
        ['mm_matchmaker_assignments', seatMmGroupAssignmentId, seatOrgMatch],
        ['mm_group_members', seatMmGroupId, seatOrgMatch], // filtered by group below
        ['sd_participants', seatSdPartDana, seatOrgDating],
        ['sal_appointments', seatSalApptNegativeId, seatOrgSalon],
        ['cls_review_assignments', seatClsReviewAssignmentId, seatOrgA],
      ]
      for (const [table, id, expectedOrg] of stamped) {
        const col = table === 'mm_group_members' ? 'group_id' : 'id'
        const r = await seatAdmin.from(table).select('org_id').eq(col, id).limit(1).single()
        expect(r.error, `service-role read of ${table} failed: ${JSON.stringify(r.error)}`).toBeNull()
        expect(r.data!.org_id, `${table}.org_id is not the org the scope-sync trigger should have stamped`).toBe(
          expectedOrg,
        )
      }

      for (const [orgId, userId, who] of [
        [seatOrgMatch, seatMelId, 'mel in demo-match'],
        [seatOrgMatch, seatEveId, 'eve in demo-match'],
        [seatOrgDating, seatDanaId, 'dana in demo-dating'],
        [seatOrgDating, seatEveId, 'eve in demo-dating'],
        [seatOrgDating, seatFrankId, 'frank in demo-dating'],
        [seatOrgSalon, seatDanaId, 'dana in demo-salon'],
        [seatOrgA, seatDanaId, 'dana in demo-a'],
      ] as const) {
        const m = await seatReadMembership(orgId, userId)
        expect(m?.status, `${who} is not an ACTIVE org member — the fixture premise is wrong`).toBe('active')
      }
    })

    it('CONTROL: there are no PRE-EXISTING orphaned seats, so each negative below is created by its own fixture', async () => {
      // Seed state is `all active`. If a prior run leaked a revoked
      // membership, a negative could pass for that reason instead of the
      // conjunct — so state it, rather than assume it.
      const rows = await seatAdmin
        .from('org_members')
        .select('org_id, user_id, status')
        .in('org_id', [seatOrgA, seatOrgMatch, seatOrgDating, seatOrgSalon])
      expect(rows.error).toBeNull()
      expect(rows.data!.length, 'the four fixture orgs have no members — the seed did not run').toBeGreaterThan(0)
      expect(
        rows.data!.filter((r) => r.status !== 'active'),
        'a membership in one of the fixture orgs is already non-active before this block ran — investigate before trusting the negatives',
      ).toEqual([])
    })
  })

  // =========================================================================
  // 1. MATCHMAKING — HIGH
  // =========================================================================
  describe('matchmaking: an ex-matchmaker keeps nothing (mm_matchmaker_can_see + 2 inline arms)', () => {
    it('CONTROL: the questionnaires and pair scores exist, and mel reads them while she is an active member', async () => {
      const answers = await seatAdmin.from('mm_answers').select('id').eq('user_id', seatCharlieId)
      expect(answers.error).toBeNull()
      expect(answers.data!.length, "charlie has no mm_answers rows past RLS — 'mel sees nothing' would be vacuous")
        .toBeGreaterThan(0)

      // mel is not a party to any pair score and mm_can_manage(demo-match) is
      // false for her (she is 'matchmaker', not 'admin'), so an UNFILTERED
      // read of either table reaches her only through mm_matchmaker_can_see —
      // measured live before writing this: 6 answers, 3 pair scores.
      const melAnswers = await seatMel.from('mm_answers').select('id')
      expect(melAnswers.error).toBeNull()
      expect(melAnswers.data!.length, 'mel reads no mm_answers while assigned — the seed or her assignment is broken')
        .toBeGreaterThan(0)

      const melScores = await seatMel.from('mm_pair_scores').select('id')
      expect(melScores.error).toBeNull()
      expect(melScores.data!.length, 'mel reads no mm_pair_scores while assigned').toBeGreaterThan(0)

      const rpc = await seatMel.rpc('mm_matchmaker_can_see', {
        check_org_id: seatOrgMatch,
        check_single_id: seatCharlieId,
      })
      expect(rpc.error, `mm_matchmaker_can_see errored: ${JSON.stringify(rpc.error)}`).toBeNull()
      expect(rpc.data, 'mm_matchmaker_can_see is false for a real assigned matchmaker').toBe(true)
    })

    it('her org seat DELETED: mel reads no questionnaires and no pair scores, while her assignment row survives', async () => {
      // PRE-MIGRATION: mel still reads 6 mm_answers and 3 mm_pair_scores and
      // the rpc returns true — all three assertions below FAIL.
      await seatWithMembershipRevoked(seatOrgMatch, seatMelId, 'delete', 'mel in demo-match', async () => {
        const answers = await seatMel.from('mm_answers').select('id')
        expect(answers.error).toBeNull()
        expect(answers.data, "an ex-member matchmaker read her singles' QUESTIONNAIRES through a bare seat").toEqual([])

        const scores = await seatMel.from('mm_pair_scores').select('id')
        expect(scores.error).toBeNull()
        expect(scores.data, 'an ex-member matchmaker read PAIR SCORES through a bare seat').toEqual([])

        const rpc = await seatMel.rpc('mm_matchmaker_can_see', {
          check_org_id: seatOrgMatch,
          check_single_id: seatCharlieId,
        })
        expect(rpc.error).toBeNull()
        expect(rpc.data, 'mm_matchmaker_can_see returned TRUE for a bare seat held by a non-member').toBe(false)

        // THE MECHANISM. Nothing FKs org_members, so the seat is untouched —
        // the denial therefore comes from the new conjunct, not from the
        // roster row having disappeared with the membership.
        const seat = await seatAdmin
          .from('mm_matchmaker_assignments')
          .select('id')
          .eq('id', seatMmCharlieAssignmentId)
        expect(seat.data?.length, 'the assignment row vanished — this test is then proving the wrong thing').toBe(1)

        // And the data is still there to be read, so the empty results above
        // are a denial and not an empty table.
        const still = await seatAdmin.from('mm_answers').select('id').eq('user_id', seatCharlieId)
        expect(still.data!.length, 'charlie mm_answers disappeared mid-test').toBeGreaterThan(0)
      })
    })

    it('her org seat downgraded to PENDING (a re-invite): the same denial — is_org_member requires ACTIVE', async () => {
      // The case a delete-only test misses entirely. removeOrgMember is one
      // way in; re-inviting is the other, and it leaves status = 'pending'.
      // PRE-MIGRATION: identical failure to the delete case.
      await seatWithMembershipRevoked(seatOrgMatch, seatMelId, 'pending', 'mel in demo-match', async () => {
        const answers = await seatMel.from('mm_answers').select('id')
        expect(answers.data, "a PENDING member read her singles' questionnaires through a bare seat").toEqual([])
        const rpc = await seatMel.rpc('mm_matchmaker_can_see', {
          check_org_id: seatOrgMatch,
          check_single_id: seatCharlieId,
        })
        expect(rpc.data, 'mm_matchmaker_can_see returned TRUE for a PENDING member').toBe(false)
        // The membership ROW is still there — only its status changed. So this
        // is not the delete case wearing a different hat.
        const m = await seatReadMembership(seatOrgMatch, seatMelId)
        expect(m?.status, 'the fixture did not actually leave mel pending').toBe('pending')
      })
    })

    it('CONTROL: mel reads the assigned GROUP and its full roster while she is an active member', async () => {
      const group = await seatMel.from('mm_groups').select('id, name').eq('id', seatMmGroupId)
      expect(group.error).toBeNull()
      expect(group.data?.length, 'mel reads no group row while assigned to it — the fixture assignment is broken').toBe(1)

      const roster = await seatMel.from('mm_group_members').select('user_id').eq('group_id', seatMmGroupId)
      expect(roster.error).toBeNull()
      expect(roster.data?.map((r) => r.user_id), "mel does not read the group's roster while assigned").toEqual([
        seatEveId,
      ])
    })

    it('her org seat DELETED: mel reads neither the group nor its roster (the two INLINE arms, asserted separately)', async () => {
      // These MUST be asserted separately from mm_matchmaker_can_see: they are
      // inline `exists (...)` arms on mm_groups / mm_group_members, so NO
      // function change reaches them. A block that only exercised the function
      // would go green with both policies still broken — which is exactly how
      // this class of item survives a fix.
      //
      // PRE-MIGRATION: mel still reads the group row and the whole roster of
      // user_ids; both assertions FAIL.
      await seatWithMembershipRevoked(seatOrgMatch, seatMelId, 'delete', 'mel in demo-match', async () => {
        const group = await seatMel.from('mm_groups').select('id').eq('id', seatMmGroupId)
        expect(group.error).toBeNull()
        expect(group.data, 'an ex-member matchmaker read the GROUP row through a bare assignment').toEqual([])

        const roster = await seatMel.from('mm_group_members').select('user_id').eq('group_id', seatMmGroupId)
        expect(roster.error).toBeNull()
        expect(roster.data, "an ex-member matchmaker read the group's ENTIRE ROSTER through a bare assignment").toEqual(
          [],
        )

        // Non-emptiness: both rows are still there for a legitimate reader.
        const g = await seatAdmin.from('mm_groups').select('id').eq('id', seatMmGroupId)
        expect(g.data?.length, 'the fixture group vanished').toBe(1)
        const r = await seatAdmin.from('mm_group_members').select('id').eq('group_id', seatMmGroupId)
        expect(r.data?.length, 'the fixture group membership vanished').toBe(1)
      })
    })

    it('CONTROL: eve, in the assigned group, reads who is assigned to her group', async () => {
      const seen = await seatEve.from('mm_matchmaker_assignments').select('id').eq('id', seatMmGroupAssignmentId)
      expect(seen.error).toBeNull()
      expect(seen.data?.length, 'eve does not read her group’s assignment while an active member').toBe(1)

      const rpc = await seatEve.rpc('mm_assignment_covers_me', {
        check_target_group_id: seatMmGroupId,
        check_target_user_id: null,
      })
      expect(rpc.error, `mm_assignment_covers_me errored: ${JSON.stringify(rpc.error)}`).toBeNull()
      expect(rpc.data, 'mm_assignment_covers_me is false for a real group member').toBe(true)
    })

    it('her org seat DELETED: eve no longer reads the assignment covering her group (mm_assignment_covers_me)', async () => {
      // PRE-MIGRATION: eve still reads the assignment row and the rpc returns
      // true — both assertions FAIL.
      await seatWithMembershipRevoked(seatOrgMatch, seatEveId, 'delete', 'eve in demo-match', async () => {
        const seen = await seatEve.from('mm_matchmaker_assignments').select('id').eq('id', seatMmGroupAssignmentId)
        expect(seen.error).toBeNull()
        expect(seen.data, 'an ex-member read the assignment over her old group through a bare group seat').toEqual([])

        const rpc = await seatEve.rpc('mm_assignment_covers_me', {
          check_target_group_id: seatMmGroupId,
          check_target_user_id: null,
        })
        // NOT `.toBe(false)`. For a GROUP-targeted assignment `target_user_id`
        // is genuinely NULL — that is the real column value the policy passes —
        // so the first disjunct `NULL = auth.uid()` is NULL and the whole
        // expression is `NULL or false` = NULL. Postgres RLS treats NULL as
        // DENY, so null and false are the same answer; the only result that
        // would mean the fix failed is TRUE. (Pre-migration this is
        // `NULL or true` = TRUE, so the assertion still has teeth.)
        expect(
          rpc.data,
          'mm_assignment_covers_me returned TRUE for a group seat held by a non-member',
        ).not.toBe(true)

        const seat = await seatAdmin
          .from('mm_group_members')
          .select('id')
          .eq('group_id', seatMmGroupId)
          .eq('user_id', seatEveId)
        expect(seat.data?.length, 'eve’s group membership row vanished — wrong thing proved').toBe(1)
      })
    })

    it('PIN (not teeth): the own-target branch stays UNGATED — charlie still reads who is assigned to HIM', async () => {
      // Passes both before and after the migration, deliberately.
      // mm_assignment_covers_me's first branch is `check_target_user_id =
      // auth.uid()` — the caller reading their own coverage, with no org in
      // scope without adding a parameter (docs/19 "Adjacent but NOT this
      // bug"; the migration header says so explicitly). This test exists so a
      // later tidy-up that gates it FAILS here rather than silently changing
      // what an ex-member can see about themselves.
      await seatWithMembershipRevoked(seatOrgMatch, seatCharlieId, 'delete', 'charlie in demo-match', async () => {
        const seen = await seatCharlie
          .from('mm_matchmaker_assignments')
          .select('id')
          .eq('id', seatMmCharlieAssignmentId)
        expect(seen.error).toBeNull()
        expect(
          seen.data?.length,
          'the own-target branch of mm_assignment_covers_me is no longer ungated — that is a deliberate exception (docs/19 §6); if it was changed on purpose, update this pin',
        ).toBe(1)
      })
    })

    // OWED per docs/19 (recorded 2026-09-14): every test above proves the
    // SQL-side org-membership conjunct denies a seat AFTER revocation. None
    // of them exercises docs/19 §1's actual exploit sentence — "types the
    // email of someone who shares only org B with him" — a target who was
    // NEVER a demo-match member, freshly minted, not revoked. RLS itself does
    // NOT stop the INSERT (mm_can_manage is a broad staff write policy with
    // no target-membership check; modules/matchmaking/ui/manage/actions.ts's
    // app-level resolveOrgMemberUserId is the only thing that does). So these
    // two prove the second half of the defense: even if that app check were
    // ever bypassed or buggy, a bare seat minted for a genuine outsider
    // confers nothing — the same property the revocation tests proved, now
    // proved from a virgin outsider rather than an ex-member.
    it('a genuine outsider — bob, never a demo-match member — freshly assigned as matchmaker over charlie, reads nothing', async () => {
      const bobMembership = await seatReadMembership(seatOrgMatch, seatBobId)
      expect(bobMembership, 'bob already has an org_members row in demo-match — fixture assumption violated').toBeNull()

      const outsiderAssignmentId = await seatInsert(
        'mm_matchmaker_assignments',
        { org_id: seatOrgMatch, matchmaker_id: seatBobId, target_type: 'individual', target_user_id: seatCharlieId },
        'outsider matchmaker assignment (docs/19 §1)',
      )
      try {
        const answers = await seatBob.from('mm_answers').select('id').eq('user_id', seatCharlieId)
        expect(answers.error).toBeNull()
        expect(
          answers.data,
          'an outsider who was never a demo-match member read a single’s questionnaire through a freshly-minted assignment',
        ).toEqual([])

        const scores = await seatBob.from('mm_pair_scores').select('id')
        expect(scores.error).toBeNull()
        expect(scores.data, 'an outsider read pair scores through a freshly-minted assignment').toEqual([])

        const rpc = await seatBob.rpc('mm_matchmaker_can_see', {
          check_org_id: seatOrgMatch,
          check_single_id: seatCharlieId,
        })
        expect(rpc.error, `mm_matchmaker_can_see errored: ${JSON.stringify(rpc.error)}`).toBeNull()
        expect(rpc.data, 'mm_matchmaker_can_see returned TRUE for an outsider who was never a demo-match member').toBe(
          false,
        )

        // Non-vacuity: the fixture row is real, and charlie's data still exists.
        const seat = await seatAdmin.from('mm_matchmaker_assignments').select('id').eq('id', outsiderAssignmentId)
        expect(seat.data?.length, 'the outsider fixture assignment vanished').toBe(1)
        const still = await seatAdmin.from('mm_answers').select('id').eq('user_id', seatCharlieId)
        expect(still.data!.length, 'charlie mm_answers disappeared mid-test').toBeGreaterThan(0)
      } finally {
        await seatAdmin.from('mm_matchmaker_assignments').delete().eq('id', outsiderAssignmentId)
      }
    })

    it('the same outsider, freshly assigned to the fixture GROUP, reads neither the group nor its roster (the two inline arms)', async () => {
      const outsiderGroupAssignmentId = await seatInsert(
        'mm_matchmaker_assignments',
        { org_id: seatOrgMatch, matchmaker_id: seatBobId, target_type: 'group', target_group_id: seatMmGroupId },
        'outsider group assignment (docs/19 §1)',
      )
      try {
        const group = await seatBob.from('mm_groups').select('id').eq('id', seatMmGroupId)
        expect(group.error).toBeNull()
        expect(group.data, 'an outsider read the GROUP row through a freshly-minted assignment').toEqual([])

        const roster = await seatBob.from('mm_group_members').select('user_id').eq('group_id', seatMmGroupId)
        expect(roster.error).toBeNull()
        expect(
          roster.data,
          'an outsider read the group’s ENTIRE ROSTER through a freshly-minted assignment',
        ).toEqual([])

        // Non-vacuity: the group and its roster still exist for a legitimate reader.
        const g = await seatAdmin.from('mm_groups').select('id').eq('id', seatMmGroupId)
        expect(g.data?.length, 'the fixture group vanished').toBe(1)
        const r = await seatAdmin.from('mm_group_members').select('id').eq('group_id', seatMmGroupId)
        expect(r.data?.length, 'the fixture group membership vanished').toBe(1)
      } finally {
        await seatAdmin.from('mm_matchmaker_assignments').delete().eq('id', outsiderGroupAssignmentId)
      }
    })
  })

  // =========================================================================
  // 2. SPEED DATING — HIGH
  // =========================================================================
  describe('speed dating: an ejected participant keeps nothing (sd_owns_participant / sd_in_event / sd_paired_with / sd_mentors)', () => {
    it('CONTROL: dana reads her interest and her REVEALED match (with contact details) while an active member', async () => {
      const interestExists = await seatAdmin.from('sd_interest').select('id').eq('id', seatSdInterestDanaId)
      expect(interestExists.data?.length, 'the fixture interest row does not exist past RLS').toBe(1)
      const matchExists = await seatAdmin
        .from('sd_matches')
        .select('id, revealed, contact_shared')
        .eq('id', seatSdMatchId)
        .single()
      expect(matchExists.data?.revealed, 'the fixture match is not revealed — sd_matches_select would deny it anyway').toBe(
        true,
      )

      const interest = await seatDana.from('sd_interest').select('id').eq('event_id', seatSdEventId)
      expect(interest.error).toBeNull()
      expect(interest.data?.map((r) => r.id), 'dana reads none of her own interest rows while registered').toEqual([
        seatSdInterestDanaId,
      ])

      const matches = await seatDana.from('sd_matches').select('id, contact_shared').eq('event_id', seatSdEventId)
      expect(matches.error).toBeNull()
      expect(matches.data?.length, 'dana reads no revealed match while registered').toBe(1)
      expect(
        matches.data![0]!.contact_shared,
        'the match carries no contact_shared payload — the exposure under test is not present',
      ).not.toEqual({})

      const rpc = await seatDana.rpc('sd_owns_participant', { check_participant_id: seatSdPartDana })
      expect(rpc.error).toBeNull()
      expect(rpc.data, 'sd_owns_participant is false for a participant on her own row').toBe(true)
    })

    it('her org seat DELETED: dana reads no interest and no matches, while her participant row survives', async () => {
      // PRE-MIGRATION: dana still reads her interest row and the revealed
      // match INCLUDING contact_shared — the two `toEqual([])` assertions and
      // the rpc assertion all FAIL.
      await seatWithMembershipRevoked(seatOrgDating, seatDanaId, 'delete', 'dana in demo-dating', async () => {
        const interest = await seatDana.from('sd_interest').select('id').eq('event_id', seatSdEventId)
        expect(interest.error).toBeNull()
        expect(interest.data, 'an ex-member read sd_interest through a bare participant seat').toEqual([])

        const matches = await seatDana.from('sd_matches').select('id').eq('event_id', seatSdEventId)
        expect(matches.error).toBeNull()
        expect(matches.data, 'an ex-member read a REVEALED MATCH (and its contact details) through a bare seat').toEqual(
          [],
        )

        const rpc = await seatDana.rpc('sd_owns_participant', { check_participant_id: seatSdPartDana })
        expect(rpc.data, 'sd_owns_participant returned TRUE for a bare seat held by a non-member').toBe(false)

        const seat = await seatAdmin.from('sd_participants').select('id').eq('id', seatSdPartDana)
        expect(seat.data?.length, 'dana’s participant row vanished — wrong thing proved').toBe(1)
        const still = await seatAdmin.from('sd_matches').select('id').eq('id', seatSdMatchId)
        expect(still.data?.length, 'the fixture match vanished mid-test').toBe(1)
      })
    })

    it('PIN (not teeth): an ex-member still reads her OWN participant row — sd_participants_select has an ungated user_id arm', async () => {
      // Recorded so the block does not over-claim. sd_participants_select is
      // `sd_can_staff_event_of(...) OR user_id = auth.uid() OR
      // sd_paired_with(id) OR sd_mentors(id)` — the second arm is own-data
      // (docs/19 §6, LOW) and is deliberately untouched by this migration.
      // NOTE: docs/history/20260910040000-seat-authority-notes.md §5 item 5
      // says to assert dana's own participant row is denied after revocation.
      // That is wrong — sd_owns_participant does not gate that table at all.
      // The real surfaces it gates are sd_interest / sd_matches / sd_reports,
      // which the test above covers.
      await seatWithMembershipRevoked(seatOrgDating, seatDanaId, 'delete', 'dana in demo-dating', async () => {
        const own = await seatDana.from('sd_participants').select('id').eq('id', seatSdPartDana)
        expect(own.error).toBeNull()
        expect(
          own.data?.length,
          'sd_participants_select’s `user_id = auth.uid()` arm is no longer ungated — if that was deliberate, update this pin',
        ).toBe(1)
      })
    })

    it('CONTROL: dana reads the event and the live round clock while an active member', async () => {
      // The fixture event is state 'draft' ON PURPOSE, so sd_events_select's
      // `sd_is_participant AND state in (...)` arm cannot fire and this read
      // is attributable to sd_in_event alone. sd_rounds_select has only two
      // arms (staff, or sd_in_event) and dana is not staff, so it isolates the
      // predicate outright.
      const ev = await seatDana.from('sd_events').select('id, state').eq('id', seatSdEventId)
      expect(ev.error).toBeNull()
      expect(ev.data?.length, 'dana reads no event while registered in it').toBe(1)
      expect(ev.data![0]!.state, 'the fixture event is not draft — the isolation argument above no longer holds').toBe(
        'draft',
      )

      const rounds = await seatDana.from('sd_rounds').select('id').eq('event_id', seatSdEventId)
      expect(rounds.error).toBeNull()
      expect(rounds.data?.map((r) => r.id), 'dana reads no round while registered').toEqual([seatSdRoundId])

      const rpc = await seatDana.rpc('sd_in_event', { check_event_id: seatSdEventId })
      expect(rpc.error).toBeNull()
      expect(rpc.data, 'sd_in_event is false for a registered participant').toBe(true)
    })

    it('her org seat DELETED: dana reads neither the event nor the round (sd_in_event)', async () => {
      // PRE-MIGRATION: dana still reads the draft event and the live round
      // clock and the rpc returns true — all three FAIL.
      await seatWithMembershipRevoked(seatOrgDating, seatDanaId, 'delete', 'dana in demo-dating', async () => {
        const ev = await seatDana.from('sd_events').select('id').eq('id', seatSdEventId)
        expect(ev.error).toBeNull()
        expect(ev.data, 'an ex-member read the EVENT through a bare participant seat').toEqual([])

        const rounds = await seatDana.from('sd_rounds').select('id').eq('event_id', seatSdEventId)
        expect(rounds.error).toBeNull()
        expect(rounds.data, 'an ex-member read the LIVE ROUND CLOCK through a bare participant seat').toEqual([])

        const rpc = await seatDana.rpc('sd_in_event', { check_event_id: seatSdEventId })
        expect(rpc.data, 'sd_in_event returned TRUE for a bare seat held by a non-member').toBe(false)

        const still = await seatAdmin.from('sd_rounds').select('id').eq('id', seatSdRoundId)
        expect(still.data?.length, 'the fixture round vanished mid-test').toBe(1)
      })
    })

    it("PIN (not teeth): host EJECTION still does not revoke event reads — docs/19 §5, a FOUNDER DECISION left out of this migration", async () => {
      // frank's participant row is status = 'removed' (what sd_pin_participant
      // exists to let a host do, 20260709050000:1103-1145) and he IS still an
      // active demo-dating member. sd_in_event has NO status filter of any
      // kind, so he keeps reading the event and its rounds. The migration adds
      // the org conjunct AND NOTHING ELSE, precisely so this behaviour does
      // not change by accident.
      //
      // Passes before and after the migration. It is here so that if anyone
      // adds `and p.status in ('registered','waitlisted')` without the founder
      // deciding, THIS test fails and names §5.
      const seat = await seatAdmin.from('sd_participants').select('status').eq('id', seatSdPartFrankRemoved).single()
      expect(seat.data?.status, 'frank is not seated `removed` — the pin is measuring nothing').toBe('removed')
      const m = await seatReadMembership(seatOrgDating, seatFrankId)
      expect(m?.status, 'frank is not an active demo-dating member — the pin needs him to be').toBe('active')

      const rounds = await seatFrank.from('sd_rounds').select('id').eq('event_id', seatSdEventId)
      expect(rounds.error).toBeNull()
      expect(
        rounds.data?.length,
        'a REMOVED participant no longer reads the event’s rounds. If that is intended, docs/19 §5 was decided — update this pin and the migration header',
      ).toBe(1)

      const rpc = await seatFrank.rpc('sd_in_event', { check_event_id: seatSdEventId })
      expect(rpc.data, 'sd_in_event no longer admits a removed participant (docs/19 §5)').toBe(true)
    })

    it('CONTROL: dana reads her counterparty’s participant row while an active member (sd_paired_with)', async () => {
      // Isolating: of sd_participants_select's four arms, dana is not staff,
      // charlie's row is not hers, and she holds no mentor seat — so only
      // sd_paired_with can grant this.
      const other = await seatDana.from('sd_participants').select('id').eq('id', seatSdPartCharlie)
      expect(other.error).toBeNull()
      expect(other.data?.length, 'dana does not read her paired counterparty while registered').toBe(1)

      const rpc = await seatDana.rpc('sd_paired_with', { check_participant_id: seatSdPartCharlie })
      expect(rpc.error).toBeNull()
      expect(rpc.data, 'sd_paired_with is false for a real pairing').toBe(true)
    })

    it('her org seat DELETED: dana no longer reads her counterparty’s participant row (sd_paired_with)', async () => {
      // PRE-MIGRATION: dana still reads charlie's row and the rpc returns
      // true — both FAIL.
      await seatWithMembershipRevoked(seatOrgDating, seatDanaId, 'delete', 'dana in demo-dating', async () => {
        const other = await seatDana.from('sd_participants').select('id').eq('id', seatSdPartCharlie)
        expect(other.error).toBeNull()
        expect(other.data, 'an ex-member read another participant’s row through a bare pairing').toEqual([])

        const rpc = await seatDana.rpc('sd_paired_with', { check_participant_id: seatSdPartCharlie })
        expect(rpc.data, 'sd_paired_with returned TRUE for a bare seat held by a non-member').toBe(false)

        const still = await seatAdmin.from('sd_participants').select('id').eq('id', seatSdPartCharlie)
        expect(still.data?.length, 'charlie’s participant row vanished mid-test').toBe(1)
      })
    })

    it('CONTROL: eve, holding a MENTOR seat, reads her mentee while an active member (sd_mentors)', async () => {
      // eve is in no pairing, so sd_paired_with cannot be what grants this.
      const rpcPaired = await seatEve.rpc('sd_paired_with', { check_participant_id: seatSdPartCharlie })
      expect(rpcPaired.data, 'eve is paired with charlie — sd_mentors is then not what this test measures').toBe(false)

      const mentee = await seatEve.from('sd_participants').select('id').eq('id', seatSdPartCharlie)
      expect(mentee.error).toBeNull()
      expect(mentee.data?.length, 'a mentor does not read her mentee while an active member').toBe(1)

      const rpc = await seatEve.rpc('sd_mentors', { check_participant_id: seatSdPartCharlie })
      expect(rpc.error).toBeNull()
      expect(rpc.data, 'sd_mentors is false for a real mentor seat').toBe(true)
    })

    it('her org seat DELETED: eve no longer reads her mentee (sd_mentors)', async () => {
      // PRE-MIGRATION: eve still reads charlie's participant row and the rpc
      // returns true — both FAIL.
      await seatWithMembershipRevoked(seatOrgDating, seatEveId, 'delete', 'eve in demo-dating', async () => {
        const mentee = await seatEve.from('sd_participants').select('id').eq('id', seatSdPartCharlie)
        expect(mentee.error).toBeNull()
        expect(mentee.data, 'an ex-member read her mentee’s participant row through a bare mentor seat').toEqual([])

        const rpc = await seatEve.rpc('sd_mentors', { check_participant_id: seatSdPartCharlie })
        expect(rpc.data, 'sd_mentors returned TRUE for a bare mentor seat held by a non-member').toBe(false)

        const seat = await seatAdmin
          .from('sd_participants')
          .select('id, seat_type, mentee_participant_id')
          .eq('id', seatSdPartEveMentor)
          .maybeSingle()
        expect(seat.data?.seat_type, 'eve’s mentor seat vanished — wrong thing proved').toBe('mentor')
        expect(seat.data?.mentee_participant_id, 'eve’s mentor seat lost its mentee').toBe(seatSdPartCharlie)
      })
    })
  })

  // =========================================================================
  // 3. NAIL SALON — MEDIUM (customer PII, and the only WRITE in the set)
  // =========================================================================
  describe('nail salon: an ex-stylist keeps nothing (sal_worker_sees_customer + 3 inline arms)', () => {
    it("CONTROL: the customer's PII exists, and dana reads it while an active member — and NOT via an operate grant", async () => {
      // Measured live before writing this: dana cannot operate Downtown
      // (sal_can_operate_location = false), so her whole salon reach comes
      // through seat arms. Asserting it here matters because
      // sal_can_operate_location resolves through module_caller_covers_role,
      // which has ALSO required active membership since 20260727010000 — if
      // dana could operate, the negatives below would pass through that arm
      // collapsing rather than through the conjunct under test.
      const canOperate = await seatDana.rpc('sal_can_operate_location', {
        check_org_id: seatOrgSalon,
        check_location_id: seatSalLocationId,
      })
      expect(canOperate.error).toBeNull()
      expect(canOperate.data, 'dana CAN operate the location — she is the wrong fixture user for these negatives').toBe(
        false,
      )

      const pii = await seatAdmin
        .from('sal_customers')
        .select('id, full_name, phone, email')
        .eq('id', seatSalCustomerId)
        .single()
      expect(pii.error).toBeNull()
      expect(pii.data!.phone, 'the seeded customer has no phone — the PII exposure under test is not present').toBeTruthy()

      const seen = await seatDana.from('sal_customers').select('id, full_name, phone').eq('id', seatSalCustomerId)
      expect(seen.error).toBeNull()
      expect(seen.data?.length, 'dana reads no customer while she is the assigned worker').toBe(1)
      expect(seen.data![0]!.phone, 'dana reads the customer row but not the phone column').toBeTruthy()

      const rpc = await seatDana.rpc('sal_worker_sees_customer', { check_customer_id: seatSalCustomerId })
      expect(rpc.error).toBeNull()
      expect(rpc.data, 'sal_worker_sees_customer is false for a real assigned worker').toBe(true)
    })

    it("her org seat DELETED: dana reads no customer PII, while her appointment and worker profile both survive", async () => {
      // PRE-MIGRATION: dana still reads full_name/phone/email/notes and the
      // rpc returns true — both FAIL.
      await seatWithMembershipRevoked(seatOrgSalon, seatDanaId, 'delete', 'dana in demo-salon', async () => {
        const seen = await seatDana.from('sal_customers').select('id').eq('id', seatSalCustomerId)
        expect(seen.error).toBeNull()
        expect(seen.data, "an ex-stylist read a customer's name/phone/email/notes through a bare appointment").toEqual([])

        const rpc = await seatDana.rpc('sal_worker_sees_customer', { check_customer_id: seatSalCustomerId })
        expect(rpc.data, 'sal_worker_sees_customer returned TRUE for a bare seat held by a non-member').toBe(false)

        // THE MECHANISM, spelled out for this module because it is the
        // clearest case: revoking the org seat leaves both the appointment
        // (with its worker_id) and the worker profile completely intact.
        const appts = await seatAdmin.from('sal_appointments').select('id').eq('worker_id', seatDanaId)
        expect(appts.data?.length, 'dana’s worker_id appointments vanished with her membership').toBeGreaterThan(0)
        const wp = await seatAdmin.from('sal_worker_profiles').select('id').eq('id', seatSalWorkerProfileId)
        expect(wp.data?.length, 'dana’s worker profile vanished with her membership').toBe(1)
        const cust = await seatAdmin.from('sal_customers').select('id').eq('id', seatSalCustomerId)
        expect(cust.data?.length, 'the customer row vanished mid-test').toBe(1)
      })
    })

    it('CONTROL: dana reads her own appointment history while an active member (sal_appointments_select inline arm)', async () => {
      // Unfiltered: sal_can_operate_location is false (asserted above) and she
      // is not the customer, so every row reaches her through
      // `worker_id = auth.uid()`.
      const appts = await seatDana.from('sal_appointments').select('id')
      expect(appts.error).toBeNull()
      expect(appts.data?.length, 'dana reads no appointments while an active worker').toBeGreaterThan(0)
    })

    it('her org seat DELETED: dana reads no appointment history (sal_appointments_select inline arm, asserted separately)', async () => {
      // Its own test: this is an inline `worker_id = auth.uid()` disjunct, so
      // no function change reaches it.
      // PRE-MIGRATION: dana still reads her whole appointment history — FAILS.
      await seatWithMembershipRevoked(seatOrgSalon, seatDanaId, 'delete', 'dana in demo-salon', async () => {
        const appts = await seatDana.from('sal_appointments').select('id')
        expect(appts.error).toBeNull()
        expect(appts.data, 'an ex-stylist read her whole appointment history through a bare worker_id').toEqual([])
      })
    })

    it('CONTROL: dana ADVANCES a checked_in appointment while an active member (sal_appointments_update_worker)', async () => {
      // The only WRITE in the whole set. checked_in -> in_progress exercises
      // USING (`state in ('checked_in','in_progress')`) and WITH CHECK
      // (`... 'in_progress' ...`) together, and passes sal_pin_appointment's
      // own transition ladder.
      const before = await seatAdmin.from('sal_appointments').select('state').eq('id', seatSalApptControlId).single()
      expect(before.data?.state, 'the control appointment is not checked_in — the write test cannot run').toBe(
        'checked_in',
      )

      const upd = await seatDana
        .from('sal_appointments')
        .update({ state: 'in_progress', notes: 'seat-authority CONTROL' })
        .eq('id', seatSalApptControlId)
        .select('id, state')
      expect(upd.error, `dana’s worker update failed: ${JSON.stringify(upd.error)}`).toBeNull()
      expect(upd.data?.length, 'dana’s update matched no row while she is the active assigned worker').toBe(1)

      const after = await seatAdmin
        .from('sal_appointments')
        .select('state, notes')
        .eq('id', seatSalApptControlId)
        .single()
      expect(after.data?.state, 'the appointment did not actually advance').toBe('in_progress')
      expect(after.data?.notes, 'the worker’s note was not written').toBe('seat-authority CONTROL')
    })

    it('her org seat DELETED: dana can no longer advance or annotate an appointment (the only WRITE in the set)', async () => {
      // A SECOND appointment is used, not the control one reset: resetting
      // would need a service-role UPDATE, and sal_pin_appointment returns OLD
      // when auth.uid() is null — the reset would be silently discarded and
      // this test would run against an `in_progress` row, failing its USING
      // clause for the wrong reason and passing vacuously.
      //
      // PRE-MIGRATION: the update SUCCEEDS — the row flips to in_progress and
      // carries the ex-stylist's note. Both assertions FAIL.
      await seatWithMembershipRevoked(seatOrgSalon, seatDanaId, 'delete', 'dana in demo-salon', async () => {
        const upd = await seatDana
          .from('sal_appointments')
          .update({ state: 'in_progress', notes: 'seat-authority NEGATIVE — must never land' })
          .eq('id', seatSalApptNegativeId)
          .select('id, state')
        // An RLS-filtered UPDATE is not an error; it simply matches nothing.
        expect(upd.error).toBeNull()
        expect(upd.data, 'an ex-stylist’s UPDATE matched a row through a bare worker_id').toEqual([])

        // The load-bearing assertion: the row is unchanged on disk.
        const after = await seatAdmin
          .from('sal_appointments')
          .select('state, notes')
          .eq('id', seatSalApptNegativeId)
          .single()
        expect(after.data?.state, 'an ex-stylist ADVANCED an appointment after losing her org membership').toBe(
          'checked_in',
        )
        expect(after.data?.notes, 'an ex-stylist WROTE NOTES on an appointment after losing her org membership').not.toBe(
          'seat-authority NEGATIVE — must never land',
        )
      })
    })

    it('CONTROL: dana reads her own time off while an active member (sal_worker_time_off_select inline arm)', async () => {
      const exists = await seatAdmin.from('sal_worker_time_off').select('id').eq('id', seatSalTimeOffId)
      expect(exists.data?.length, 'the seeded time-off row does not exist past RLS').toBe(1)

      const seen = await seatDana.from('sal_worker_time_off').select('id').eq('id', seatSalTimeOffId)
      expect(seen.error).toBeNull()
      expect(seen.data?.length, 'dana reads no time off while an active worker').toBe(1)
    })

    it('her org seat DELETED: dana reads no time off (sal_worker_time_off_select inline arm, asserted separately)', async () => {
      // PRE-MIGRATION: dana still reads her time-off row — FAILS.
      await seatWithMembershipRevoked(seatOrgSalon, seatDanaId, 'delete', 'dana in demo-salon', async () => {
        const seen = await seatDana.from('sal_worker_time_off').select('id').eq('id', seatSalTimeOffId)
        expect(seen.error).toBeNull()
        expect(seen.data, 'an ex-stylist read her time off through a bare worker profile').toEqual([])

        const still = await seatAdmin.from('sal_worker_time_off').select('id').eq('id', seatSalTimeOffId)
        expect(still.data?.length, 'the time-off row vanished mid-test').toBe(1)
      })
    })
  })

  // =========================================================================
  // 4. CLASSROOM — MEDIUM, and the only item that reaches STORAGE
  // =========================================================================
  describe('classroom: an ex-student peer reviewer keeps nothing, files included (cls_reviews_submission)', () => {
    it("CONTROL: the submission, its file row and the real storage object all exist, and dana reads all three while an active member", async () => {
      // Non-emptiness for all three surfaces, past RLS.
      const sub = await seatAdmin.from('cls_submissions').select('id, student_id').eq('id', seatClsSubmissionId).single()
      expect(sub.error).toBeNull()
      expect(sub.data!.student_id, 'the reviewed submission is dana’s own — wrong fixture').not.toBe(seatDanaId)

      const fileRow = await seatAdmin.from('cls_submission_files').select('id').eq('id', seatClsFileRowId)
      expect(fileRow.data?.length, 'the fixture submission-file row does not exist').toBe(1)

      const asAdmin = await seatAdmin.storage.from('cls-submissions').download(seatClsStoragePath)
      expect(asAdmin.error, `the fixture storage object is not there: ${JSON.stringify(asAdmin.error)}`).toBeNull()

      // And dana is not staff/GA on this class — measured live: both false —
      // so all three reads below come through cls_reviews_submission alone.
      const notStaff = await seatDana.rpc('cls_can_manage_class', {
        check_org_id: seatOrgA,
        check_class_id: seatClsClassId,
      })
      expect(notStaff.data, 'dana can manage the class — she is the wrong fixture reviewer').toBe(false)
      const notGa = await seatDana.rpc('cls_is_ga_class', { check_org_id: seatOrgA, check_class_id: seatClsClassId })
      expect(notGa.data, 'dana is a GA on the class — she is the wrong fixture reviewer').toBe(false)

      // The STORAGE policy uses the ORG-wide helpers, not the class-scoped
      // ones above, so they have to be ruled out separately or the storage
      // control could be granted by an arm this block is not testing.
      // (cls_submissions_storage_read = cls_can_manage([1]) OR ((cls_is_ga([1])
      // OR cls_owns_submission([3]) OR cls_reviews_submission([3])) AND NOT
      // cls_submission_hidden([3])).)
      for (const [fn, arg] of [
        ['cls_can_manage', { check_org_id: seatOrgA }],
        ['cls_is_ga', { check_org_id: seatOrgA }],
        ['cls_owns_submission', { check_submission_id: seatClsSubmissionId }],
      ] as const) {
        const r = await seatDana.rpc(fn, arg)
        expect(r.error, `${fn} errored: ${JSON.stringify(r.error)}`).toBeNull()
        expect(r.data, `${fn} is TRUE for dana — the storage read below is not attributable to her reviewer seat`).toBe(
          false,
        )
      }

      const rowSeen = await seatDana.from('cls_submissions').select('id').eq('id', seatClsSubmissionId)
      expect(rowSeen.error).toBeNull()
      expect(rowSeen.data?.length, 'the assigned reviewer reads no submission row').toBe(1)

      const filesSeen = await seatDana.from('cls_submission_files').select('id').eq('id', seatClsFileRowId)
      expect(filesSeen.error).toBeNull()
      expect(filesSeen.data?.length, 'the assigned reviewer reads no submission FILE row').toBe(1)

      // THE STORAGE ARM. cls_submissions_storage_read is a different policy on
      // a different table (storage.objects) and no row-level test touches it —
      // which is why docs/19 calls this item the worst of the set: the ACTUAL
      // SOURCE FILE is downloadable by path.
      const dl = await seatDana.storage.from('cls-submissions').download(seatClsStoragePath)
      expect(dl.error, `the assigned reviewer cannot download the file: ${JSON.stringify(dl.error)}`).toBeNull()
      expect(await dl.data?.text(), 'the downloaded object is not the fixture content').toBe(seatClsFileBody)

      const rpc = await seatDana.rpc('cls_reviews_submission', { check_submission_id: seatClsSubmissionId })
      expect(rpc.error).toBeNull()
      expect(rpc.data, 'cls_reviews_submission is false for a real assigned reviewer').toBe(true)
    })

    it('her org seat DELETED: dana reads no submission row, no file row, and CANNOT DOWNLOAD THE FILE', async () => {
      // PRE-MIGRATION: all four assertions FAIL — dana still reads the
      // submission and file rows, the rpc still returns true, and the
      // download still SUCCEEDS, handing an ex-org-member another student's
      // actual submitted file.
      await seatWithMembershipRevoked(seatOrgA, seatDanaId, 'delete', 'dana in demo-a', async () => {
        const rowSeen = await seatDana.from('cls_submissions').select('id').eq('id', seatClsSubmissionId)
        expect(rowSeen.error).toBeNull()
        expect(rowSeen.data, "an ex-member read another student's SUBMISSION through a bare review assignment").toEqual(
          [],
        )

        const filesSeen = await seatDana.from('cls_submission_files').select('id').eq('id', seatClsFileRowId)
        expect(filesSeen.error).toBeNull()
        expect(filesSeen.data, "an ex-member read another student's submission FILE ROW through a bare seat").toEqual([])

        const rpc = await seatDana.rpc('cls_reviews_submission', { check_submission_id: seatClsSubmissionId })
        expect(rpc.data, 'cls_reviews_submission returned TRUE for a bare seat held by a non-member').toBe(false)

        // Storage. A denial surfaces as an error (storage-api reports an
        // RLS-invisible object as not found), so assert BOTH that it errored
        // and that no bytes came back.
        const dl = await seatDana.storage.from('cls-submissions').download(seatClsStoragePath)
        expect(dl.error, "an ex-member DOWNLOADED another student's submission file through a bare seat").not.toBeNull()
        expect(dl.data, 'the denied download still returned a body').toBeNull()

        // Non-emptiness after the fact: the object is still there, so the
        // failed download is a denial and not a missing file. This is the
        // control that makes the storage negative non-vacuous.
        const stillThere = await seatAdmin.storage.from('cls-submissions').download(seatClsStoragePath)
        expect(stillThere.error, 'the fixture object disappeared mid-test — the storage negative proves nothing').toBeNull()

        // THE MECHANISM: the review assignment row is untouched.
        const seat = await seatAdmin.from('cls_review_assignments').select('id').eq('id', seatClsReviewAssignmentId)
        expect(seat.data?.length, 'the review assignment vanished — wrong thing proved').toBe(1)
      })
    })

    it('PIN (not teeth): an ex-member still reads her OWN submissions — the `student_id = auth.uid()` arm is own-data', async () => {
      // docs/19 §6, LOW: the actor is the data subject, so no cross-tenant
      // escalation and the migration deliberately leaves it alone. Bounds the
      // claim the tests above make.
      await seatWithMembershipRevoked(seatOrgA, seatDanaId, 'delete', 'dana in demo-a', async () => {
        const own = await seatDana.from('cls_submissions').select('id').eq('student_id', seatDanaId)
        expect(own.error).toBeNull()
        expect(
          own.data?.length,
          'cls_submissions_select’s own-data arm is no longer ungated — if deliberate, update this pin and docs/19 §6',
        ).toBeGreaterThan(0)
      })
    })
  })

  // =========================================================================
  // 5. THE CLASS-LEVEL ASSERTION docs/19 ASKS FOR
  // =========================================================================
  describe('the class, in one loop: a roster row confers NOTHING once org membership ends', () => {
    // Eight predicates, four modules, one shape. This is the assertion docs/19
    // says is missing platform-wide, stated as a single property rather than
    // eight separate stories — so a NINTH roster predicate added later has an
    // obvious place to be registered.
    type SeatCase = {
      rpc: string
      args: Record<string, unknown>
      client: () => SupabaseClient
      orgId: () => string
      userId: () => string
      who: string
      roster: () => Promise<number> // surviving roster rows, via service role
    }

    const seatCases = (): SeatCase[] => [
      {
        rpc: 'mm_matchmaker_can_see',
        args: { check_org_id: seatOrgMatch, check_single_id: seatCharlieId },
        client: () => seatMel,
        orgId: () => seatOrgMatch,
        userId: () => seatMelId,
        who: 'mel, matchmaker in demo-match',
        roster: async () =>
          (await seatAdmin.from('mm_matchmaker_assignments').select('id').eq('matchmaker_id', seatMelId)).data?.length ?? 0,
      },
      {
        rpc: 'mm_assignment_covers_me',
        args: {
          check_target_group_id: seatMmGroupId,
          check_target_user_id: null,
        },
        client: () => seatEve,
        orgId: () => seatOrgMatch,
        userId: () => seatEveId,
        who: 'eve, group member in demo-match',
        roster: async () =>
          (await seatAdmin.from('mm_group_members').select('id').eq('user_id', seatEveId)).data?.length ?? 0,
      },
      {
        rpc: 'sd_owns_participant',
        args: { check_participant_id: seatSdPartDana },
        client: () => seatDana,
        orgId: () => seatOrgDating,
        userId: () => seatDanaId,
        who: 'dana, participant in demo-dating',
        roster: async () =>
          (await seatAdmin.from('sd_participants').select('id').eq('id', seatSdPartDana)).data?.length ?? 0,
      },
      {
        rpc: 'sd_in_event',
        args: { check_event_id: seatSdEventId },
        client: () => seatDana,
        orgId: () => seatOrgDating,
        userId: () => seatDanaId,
        who: 'dana, participant in demo-dating',
        roster: async () =>
          (await seatAdmin.from('sd_participants').select('id').eq('id', seatSdPartDana)).data?.length ?? 0,
      },
      {
        rpc: 'sd_paired_with',
        args: { check_participant_id: seatSdPartCharlie },
        client: () => seatDana,
        orgId: () => seatOrgDating,
        userId: () => seatDanaId,
        who: 'dana, paired in demo-dating',
        roster: async () =>
          (await seatAdmin.from('sd_participants').select('id').eq('id', seatSdPartDana)).data?.length ?? 0,
      },
      {
        rpc: 'sd_mentors',
        args: { check_participant_id: seatSdPartCharlie },
        client: () => seatEve,
        orgId: () => seatOrgDating,
        userId: () => seatEveId,
        who: 'eve, mentor in demo-dating',
        roster: async () =>
          (await seatAdmin.from('sd_participants').select('id').eq('id', seatSdPartEveMentor)).data?.length ?? 0,
      },
      {
        rpc: 'sal_worker_sees_customer',
        args: { check_customer_id: seatSalCustomerId },
        client: () => seatDana,
        orgId: () => seatOrgSalon,
        userId: () => seatDanaId,
        who: 'dana, worker in demo-salon',
        roster: async () =>
          (await seatAdmin.from('sal_appointments').select('id').eq('worker_id', seatDanaId)).data?.length ?? 0,
      },
      {
        rpc: 'cls_reviews_submission',
        args: { check_submission_id: seatClsSubmissionId },
        client: () => seatDana,
        orgId: () => seatOrgA,
        userId: () => seatDanaId,
        who: 'dana, peer reviewer in demo-a',
        roster: async () =>
          (await seatAdmin.from('cls_review_assignments').select('id').eq('id', seatClsReviewAssignmentId)).data
            ?.length ?? 0,
      },
    ]

    it('CONTROL: all 8 seat predicates return TRUE for their holders while they are active org members', async () => {
      // Without this, the negative loop below is satisfied by eight
      // misconfigured fixtures just as happily as by eight working conjuncts.
      for (const c of seatCases()) {
        const r = await c.client().rpc(c.rpc, c.args)
        expect(r.error, `${c.rpc} errored for ${c.who}: ${JSON.stringify(r.error)}`).toBeNull()
        expect(r.data, `${c.rpc} is FALSE for ${c.who} while she holds an active membership — fixture is wrong`).toBe(
          true,
        )
        expect(await c.roster(), `${c.rpc}: ${c.who} holds no roster row at all`).toBeGreaterThan(0)
      }
    })

    it('all 8 fail once the holder’s org membership ends — while every roster row survives untouched', async () => {
      // THE CLASS-LEVEL ASSERTION. docs/03 #20: a per-entity SEAT is not
      // authority.
      // PRE-MIGRATION: all eight return TRUE and this test fails eight times
      // over. Each iteration revokes and restores independently, so a failure
      // in one does not leave another module's fixture orphaned.
      for (const c of seatCases()) {
        await seatWithMembershipRevoked(c.orgId(), c.userId(), 'delete', c.who, async () => {
          const r = await c.client().rpc(c.rpc, c.args)
          expect(r.error, `${c.rpc} errored for ${c.who}: ${JSON.stringify(r.error)}`).toBeNull()
          // `.not.toBe(true)`, not `.toBe(false)`: seven of the eight return a
          // plain false, but `mm_assignment_covers_me` returns NULL for a
          // group-targeted assignment (its `target_user_id` argument is really
          // null, so `NULL = auth.uid()` makes the whole expression NULL).
          // Postgres RLS denies on NULL, so both answers mean "grants nothing";
          // TRUE is the only failure. Pre-migration all eight return TRUE.
          expect(
            r.data,
            `${c.rpc} returned TRUE for ${c.who} after her org membership ended — a roster row is still standalone authority`,
          ).not.toBe(true)
          expect(
            await c.roster(),
            `${c.rpc}: ${c.who}'s roster row disappeared with her membership, so the denial proves nothing about the conjunct`,
          ).toBeGreaterThan(0)
        })
      }
    })

    it('and all 8 pass again once membership is restored — the fix narrows nothing permanently', async () => {
      // docs/history/20260910040000-seat-authority-notes.md §5 item 14: cheap
      // insurance that eight `create or replace`s did not accidentally break a
      // working path, and simultaneously proof that every restore above
      // actually took effect.
      for (const c of seatCases()) {
        const r = await c.client().rpc(c.rpc, c.args)
        expect(r.error).toBeNull()
        expect(r.data, `${c.rpc} is still FALSE for ${c.who} after her membership was restored`).toBe(true)
      }
    })
  })

  // =========================================================================
  // 5b. THE MODULE-ROLE DIMENSION (20260915010000)
  //
  // Everything above revokes ORG MEMBERSHIP. These revoke only the MODULE
  // ROLE and leave org membership ACTIVE — the founder's own question on
  // 2026-09-10 ("still part of the org but no longer part of the module") and
  // arguably the more common administrative act of the two.
  //
  // EVERY test here calls seatExpectStillOrgMember() inside the revocation.
  // That is not decoration: without it, a passing negative could simply be
  // 20260910040000 working, and this whole block would prove nothing new.
  // =========================================================================
  describe('module-role dimension: a seat dies when the ROLE dies, org membership intact', () => {
    it('CONTROL: the migration under test is applied (and names what is missing if not)', async () => {
      // Same method as the org-dimension control: read the LIVE CATALOG, never
      // the migration file. PRE-MIGRATION this FAILS and names the un-gated
      // objects, which explains at a glance why every negative below failed.
      const sql = postgres(seatDbUrl, { prepare: false, max: 1 })
      try {
        // FOUR functions gain the ROLE conjunct. cls_set_preferred_name is
        // deliberately NOT one of them — it gains the ORG conjunct only (both
        // adversarial reviews showed the role version would silently stop a
        // professor renaming herself), so it is asserted separately below
        // rather than being quietly dropped from the list.
        const fns = await sql<{ proname: string; role_gated: boolean }[]>`
          select p.proname::text as proname,
                 (pg_get_functiondef(p.oid) ilike '%mm_is_matchmaker%'
                   or pg_get_functiondef(p.oid) ilike '%mm_is_single%'
                   or pg_get_functiondef(p.oid) ilike '%sal_is_worker%'
                   or pg_get_functiondef(p.oid) ilike '%cls_is_class_member%') as role_gated
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname in ('mm_matchmaker_can_see', 'mm_assignment_covers_me',
                              'sal_worker_sees_customer', 'cls_reviews_submission')
          order by p.proname
        `
        expect(fns.length, 'the four role-gated functions are not all present').toBe(4)
        expect(
          fns.filter((f) => !f.role_gated).map((f) => f.proname),
          'these functions do NOT consult the module role — 20260915010000 is not applied',
        ).toEqual([])

        // cls_set_preferred_name: ORG-gated, and it had NO gate of any kind
        // before this migration, so this still has teeth.
        const pref = await sql<{ org_gated: boolean }[]>`
          select pg_get_functiondef(p.oid) ilike '%is_org_member%' as org_gated
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'cls_set_preferred_name'
        `
        expect(pref.length, 'cls_set_preferred_name is missing').toBe(1)
        expect(
          pref[0]!.org_gated,
          'cls_set_preferred_name has no org-membership gate — 20260915010000 is not applied',
        ).toBe(true)

        // The policy half, which no function change can reach.
        const pols = await sql<{ policyname: string; role_gated: boolean }[]>`
          select policyname::text as policyname,
                 (coalesce(qual, '') || ' ' || coalesce(with_check, '')) ilike '%_is_%' as role_gated
          from pg_policies
          where policyname in ('mm_assignments_select', 'sal_appointments_select',
                               'sal_appointments_update_worker', 'sal_worker_time_off_select',
                               'cls_review_assignments_select', 'cls_review_assignments_update_reviewer')
          order by policyname
        `
        expect(pols.length, 'the six role-gated policies are not all present').toBe(6)
        expect(
          pols.filter((p) => !p.role_gated).map((p) => p.policyname),
          'these policies do NOT consult the module role — 20260915010000 is not applied',
        ).toEqual([])
      } finally {
        await sql.end()
      }
    })

    // ---- MATCHMAKING ------------------------------------------------------
    it('mel loses the matchmaker ROLE (still in the org): no questionnaires, no scores, no own assignment row', async () => {
      // PRE-MIGRATION every assertion here FAILS: mm_matchmaker_can_see and
      // mm_assignments_select consulted only is_org_member, which is still
      // true throughout this test by construction.
      await seatWithModuleRoleRevoked(seatOrgMatch, seatMelId, 'matchmaking', 'matchmaker', 'mel', async () => {
        await seatExpectStillOrgMember(seatOrgMatch, seatMelId, 'mel')

        const answers = await seatMel.from('mm_answers').select('id')
        expect(answers.error).toBeNull()
        expect(answers.data, "an ex-matchmaker still in the org read her singles' QUESTIONNAIRES").toEqual([])

        const scores = await seatMel.from('mm_pair_scores').select('id')
        expect(scores.error).toBeNull()
        expect(scores.data, 'an ex-matchmaker still in the org read PAIR SCORES').toEqual([])

        const rpc = await seatMel.rpc('mm_matchmaker_can_see', {
          check_org_id: seatOrgMatch,
          check_single_id: seatCharlieId,
        })
        expect(rpc.error).toBeNull()
        expect(rpc.data, 'mm_matchmaker_can_see returned TRUE for someone who no longer holds the role').toBe(false)

        // The §1.3 half-fixed policy: her OWN assignment row, which
        // 20260910040000 left on a completely bare `matchmaker_id = auth.uid()`
        // arm.
        const own = await seatMel.from('mm_matchmaker_assignments').select('id').eq('id', seatMmCharlieAssignmentId)
        expect(own.error).toBeNull()
        expect(own.data, 'an ex-matchmaker read her own assignment row through the bare arm').toEqual([])

        // Non-vacuity: the seat and the data both still exist.
        const seat = await seatAdmin
          .from('mm_matchmaker_assignments')
          .select('id')
          .eq('id', seatMmCharlieAssignmentId)
        expect(seat.data?.length, 'the assignment row vanished — wrong thing proved').toBe(1)
        const still = await seatAdmin.from('mm_answers').select('id').eq('user_id', seatCharlieId)
        expect(still.data!.length, "charlie's answers disappeared mid-test").toBeGreaterThan(0)
      })
    })

    it('mel loses the matchmaker ROLE: she reads neither the assigned GROUP nor its roster (§1.4/1.5, the two INLINE arms)', async () => {
      // These MUST be asserted separately from mm_matchmaker_can_see: they are
      // inline `exists (...)` arms on mm_groups / mm_group_members, so no
      // function change reaches them. The adversarial review found the draft
      // had missed both — the migration would have claimed matchmaking's role
      // half was closed while an ex-matchmaker still in the org kept reading
      // every assigned group and its ENTIRE roster of user_ids (in demo-match,
      // the dating pool's membership).
      await seatWithModuleRoleRevoked(seatOrgMatch, seatMelId, 'matchmaking', 'matchmaker', 'mel', async () => {
        await seatExpectStillOrgMember(seatOrgMatch, seatMelId, 'mel')

        const group = await seatMel.from('mm_groups').select('id').eq('id', seatMmGroupId)
        expect(group.error).toBeNull()
        expect(group.data, 'an ex-matchmaker still in the org read the GROUP row').toEqual([])

        const roster = await seatMel.from('mm_group_members').select('user_id').eq('group_id', seatMmGroupId)
        expect(roster.error).toBeNull()
        expect(roster.data, "an ex-matchmaker still in the org read the group's ENTIRE ROSTER").toEqual([])

        // Non-emptiness: both rows are still there for a legitimate reader.
        const g = await seatAdmin.from('mm_groups').select('id').eq('id', seatMmGroupId)
        expect(g.data?.length, 'the fixture group vanished').toBe(1)
        const r = await seatAdmin.from('mm_group_members').select('id').eq('group_id', seatMmGroupId)
        expect(r.data?.length, 'the fixture group membership vanished').toBe(1)
      })
    })

    it('PIN (not teeth): a single who loses the `single` role still reads WHO is assigned to him', async () => {
      // mm_assignment_covers_me's FIRST arm (check_target_user_id =
      // auth.uid()) is deliberately ungated — the caller reading their own
      // coverage, with no org in scope. 20260915010000 gates only the GROUP
      // arm. This pins that choice so gating arm 1 later fails a test rather
      // than silently changing what a person sees about themselves.
      await seatWithModuleRoleRevoked(seatOrgMatch, seatCharlieId, 'matchmaking', 'single', 'charlie', async () => {
        await seatExpectStillOrgMember(seatOrgMatch, seatCharlieId, 'charlie')
        const seen = await seatCharlie
          .from('mm_matchmaker_assignments')
          .select('id')
          .eq('id', seatMmCharlieAssignmentId)
        expect(seen.error).toBeNull()
        expect(
          seen.data?.length,
          'the own-target arm of mm_assignment_covers_me is no longer ungated — that is deliberate (docs/19 §6); if it was changed on purpose, update this pin',
        ).toBe(1)
      })
    })

    // ---- NAIL SALON -------------------------------------------------------
    it('dana loses the worker ROLE (still in the org): no customer PII, no appointments, no time off', async () => {
      // The exploit this closes: a stylist re-badged to the front desk keeps
      // her org seat, so 20260910040000 does nothing here — yet she kept
      // reading the name/phone/email/notes of every customer she ever served.
      await seatWithModuleRoleRevoked(seatOrgSalon, seatDanaId, 'nail-salon', 'worker', 'dana', async () => {
        await seatExpectStillOrgMember(seatOrgSalon, seatDanaId, 'dana')

        const customers = await seatDana.from('sal_customers').select('id')
        expect(customers.error).toBeNull()
        expect(customers.data, "an ex-worker still in the org read customer PII (sal_worker_sees_customer)").toEqual([])

        const appts = await seatDana.from('sal_appointments').select('id')
        expect(appts.error).toBeNull()
        expect(appts.data, 'an ex-worker still in the org read appointments through the worker arm').toEqual([])

        const timeOff = await seatDana.from('sal_worker_time_off').select('id')
        expect(timeOff.error).toBeNull()
        expect(timeOff.data, 'an ex-worker still in the org read time off through the inline profile arm').toEqual([])

        const rpc = await seatDana.rpc('sal_worker_sees_customer', { check_customer_id: seatSalCustomerId })
        expect(rpc.error).toBeNull()
        expect(rpc.data, 'sal_worker_sees_customer returned TRUE for someone who no longer holds the role').toBe(false)

        // Non-vacuity: all three surfaces still hold rows for a real reader.
        const c = await seatAdmin.from('sal_customers').select('id').eq('id', seatSalCustomerId)
        expect(c.data?.length, 'the seeded customer vanished').toBe(1)
        const t = await seatAdmin.from('sal_worker_time_off').select('id').eq('id', seatSalTimeOffId)
        expect(t.data?.length, 'the seeded time-off row vanished').toBe(1)
      })
    })

    it('dana loses the worker ROLE: she can no longer ADVANCE or ANNOTATE an appointment (the WRITE)', async () => {
      await seatWithModuleRoleRevoked(seatOrgSalon, seatDanaId, 'nail-salon', 'worker', 'dana', async () => {
        await seatExpectStillOrgMember(seatOrgSalon, seatDanaId, 'dana')

        const before = await seatAdmin
          .from('sal_appointments')
          .select('state')
          .eq('id', seatSalApptRoleNegativeId)
          .single()
        expect(before.data?.state, 'the role-negative appointment is not checked_in — the write test cannot run').toBe(
          'checked_in',
        )

        const upd = await seatDana
          .from('sal_appointments')
          .update({ state: 'in_progress', notes: 'role-dimension NEGATIVE — must never land' })
          .eq('id', seatSalApptRoleNegativeId)
          .select('id, state')
        expect(upd.error).toBeNull()
        expect(upd.data, "an ex-worker's UPDATE matched a row while she still held org membership").toEqual([])

        const after = await seatAdmin
          .from('sal_appointments')
          .select('state, notes')
          .eq('id', seatSalApptRoleNegativeId)
          .single()
        expect(after.data?.state, 'an ex-worker ADVANCED an appointment after losing only her role').toBe('checked_in')
        expect(after.data?.notes, 'an ex-worker WROTE NOTES after losing only her role').not.toBe(
          'role-dimension NEGATIVE — must never land',
        )
      })
    })

    // ---- CLASSROOM — including THE LIVE WRITE -----------------------------
    it('THE LIVE WRITE: an unenrolled peer reviewer can no longer GRADE a current student’s work', async () => {
      // docs/19's sharpest unaccounted-for finding, and founder decision 3
      // ("this obviously needs to be fixed"). Before 20260915010000,
      // cls_review_assignments_update_reviewer was `reviewer_id = auth.uid()
      // AND locked = false` with no membership and no role conjunct — so
      // 20260910040000 stopped an offboarded reviewer READING the submission
      // while leaving them able to WRITE a grade onto it. Here dana keeps her
      // org seat and loses only the class enrolment, so the org conjunct is
      // irrelevant by construction and the role conjunct is the only thing
      // that can deny this.
      //
      // dana's classroom grant is SCOPED to the class's node (enrolment is a
      // scoped grant since slice 2b), which is why cls_is_class_member — not
      // a global has_module_role wrapper — is the right predicate.
      await seatWithModuleRoleRevoked(seatOrgA, seatDanaId, 'classroom', 'student', 'dana', async () => {
        await seatExpectStillOrgMember(seatOrgA, seatDanaId, 'dana')

        const graded = await seatDana
          .from('cls_review_assignments')
          .update({ grade: 99, grade_submitted_at: new Date().toISOString() })
          .eq('id', seatClsReviewAssignmentId)
          .select('id, grade')
        expect(graded.error).toBeNull()
        expect(graded.data, 'an UNENROLLED peer reviewer WROTE A GRADE on a current student’s work').toEqual([])

        // On disk, which is what actually matters.
        const after = await seatAdmin
          .from('cls_review_assignments')
          .select('grade')
          .eq('id', seatClsReviewAssignmentId)
          .single()
        expect(after.data?.grade, 'the grade landed despite the UPDATE reporting no rows').not.toBe(99)

        // And the read half, same revocation.
        const rpc = await seatDana.rpc('cls_reviews_submission', { check_submission_id: seatClsSubmissionId })
        expect(rpc.error).toBeNull()
        expect(rpc.data, 'cls_reviews_submission returned TRUE for an unenrolled reviewer').toBe(false)

        const sub = await seatDana.from('cls_submissions').select('id').eq('id', seatClsSubmissionId)
        expect(sub.error).toBeNull()
        expect(sub.data, 'an unenrolled reviewer read the submission ROW').toEqual([])

        const files = await seatDana.from('cls_submission_files').select('id').eq('submission_id', seatClsSubmissionId)
        expect(files.error).toBeNull()
        expect(files.data, 'an unenrolled reviewer read the submission FILE rows').toEqual([])

        // §3.2: her own assignment row, previously on a bare reviewer arm.
        const own = await seatDana.from('cls_review_assignments').select('id').eq('id', seatClsReviewAssignmentId)
        expect(own.error).toBeNull()
        expect(own.data, 'an unenrolled reviewer read her own assignment row through the bare arm').toEqual([])

        // Non-vacuity: everything is still there for a legitimate reader.
        const ra = await seatAdmin.from('cls_review_assignments').select('id').eq('id', seatClsReviewAssignmentId)
        expect(ra.data?.length, 'the review assignment vanished — wrong thing proved').toBe(1)
        const s = await seatAdmin.from('cls_submissions').select('id').eq('id', seatClsSubmissionId)
        expect(s.data?.length, 'the submission vanished — wrong thing proved').toBe(1)
      })
    })

    it('cls_set_preferred_name: an ex-ORG-member can no longer rename themselves on a live roster', async () => {
      // A SECURITY DEFINER function that had NO authority check of any kind
      // (docs/03 #13 is the rule it broke). The gate is added in its WHERE
      // clause, so the call still succeeds and simply updates nothing — the
      // assertion therefore has to read the ROW, not the RPC's return value,
      // which is void either way.
      //
      // DELIBERATELY AN ORG REVOCATION. This test originally revoked the ROLE,
      // matching an earlier draft of 20260915010000 that gated this function on
      // cls_is_class_member. Both adversarial reviewers caught that this would
      // silently stop a PROFESSOR renaming herself — classroom staff hold
      // GLOBAL grants and cls_is_class_member requires `scope_ref is not null`
      // — so the migration now applies the ORG conjunct here and nothing else,
      // and this test follows it. The still-open half (an unenrolled student
      // who remains listed on the roster) is recorded in docs/19, not asserted
      // here, because asserting it would pin behaviour the migration
      // deliberately does not implement.
      const beforeRow = await seatAdmin
        .from('cls_class_members')
        .select('preferred_first_name')
        .eq('class_id', seatClsClassId)
        .eq('user_id', seatDanaId)
        .maybeSingle()
      expect(beforeRow.data, 'dana has no cls_class_members row — this test would be vacuous').not.toBeNull()
      const original = beforeRow.data!.preferred_first_name as string | null

      await seatWithMembershipRevoked(seatOrgA, seatDanaId, 'delete', 'dana in demo-a', async () => {
        const call = await seatDana.rpc('cls_set_preferred_name', {
          check_class_id: seatClsClassId,
          first_name: 'OrgRevoked',
          last_name: 'MustNotLand',
        })
        expect(call.error).toBeNull() // a no-op, not an error — by design

        const after = await seatAdmin
          .from('cls_class_members')
          .select('preferred_first_name, preferred_last_name')
          .eq('class_id', seatClsClassId)
          .eq('user_id', seatDanaId)
          .single()
        expect(
          after.data?.preferred_first_name ?? null,
          'an ex-org-member renamed themselves on a live class roster',
        ).toBe(original)
        expect(after.data?.preferred_last_name, 'the surname landed too').not.toBe('MustNotLand')
      })
    })

    it('PIN: a PROFESSOR (global grant, on the roster) can still rename herself — the regression both reviews caught', async () => {
      // The false revocation that an earlier draft of this migration would have
      // shipped. alice holds a GLOBAL classroom grant and sits on the roster as
      // 'professor'; cls_is_class_member is FALSE for her because it requires
      // `scope_ref is not null`. Note module_scope_covers(NULL, node) returns
      // TRUE, so coverage is NOT what excludes her — reading coverage alone
      // would mislead. This test fails if anyone later "tightens"
      // cls_set_preferred_name to the role conjunct.
      const call = await alice.rpc('cls_set_preferred_name', {
        check_class_id: seatClsClassId,
        first_name: 'Prof',
        last_name: 'Alice',
      })
      expect(call.error).toBeNull()
      const after = await seatAdmin
        .from('cls_class_members')
        .select('preferred_first_name')
        .eq('class_id', seatClsClassId)
        .eq('user_id', seatAliceId)
        .maybeSingle()
      expect(after.data, 'alice is not on the class roster — this pin would be vacuous').not.toBeNull()
      expect(
        after.data?.preferred_first_name,
        'a professor with a GLOBAL classroom grant can no longer set her own preferred name — cls_set_preferred_name was tightened to the role conjunct, which is the exact regression 20260915010000 avoided on purpose',
      ).toBe('Prof')
    })

    // ---- SPEED DATING — ORG dimension only (see the migration header) -----
    it('sd_participants_update_self: an ex-ORG-member can no longer edit their own participant row', async () => {
      // The one speed-dating gap NOT entangled with the audience/mentor role
      // question: this policy was `user_id = auth.uid()` with no org conjunct
      // at all. The pin trigger blocks the dangerous columns, but checked_in
      // and the opt-in profile card that paired participants read were
      // writable by someone who had left the org entirely.
      //
      // Deliberately an ORG revocation, not a role one — 20260915010000 adds
      // is_org_member here and NO role conjunct, because requiring the
      // 'participant' role would revoke audience and mentor seats, which have
      // no role of their own.
      const before = await seatAdmin
        .from('sd_participants')
        .select('checked_in')
        .eq('id', seatSdPartCharlie)
        .single()
      expect(before.error, 'the fixture participant row is missing — this test would be vacuous').toBeNull()

      await seatWithMembershipRevoked(seatOrgDating, seatCharlieId, 'delete', 'charlie in demo-dating', async () => {
        const upd = await seatCharlie
          .from('sd_participants')
          .update({ checked_in: !before.data?.checked_in })
          .eq('id', seatSdPartCharlie)
          .select('id')

        // TWO ACCEPTABLE SHAPES OF REFUSAL, and which one you get is itself a
        // finding — measured here, not assumed. PRE-MIGRATION this raises
        // P0001 'Unknown event <id>': sd_sync_from_event is a BEFORE INSERT OR
        // UPDATE trigger that re-derives org_id by SELECTing sd_events, and it
        // is NOT `security definer` (verified live), so once the caller loses
        // org membership no sd_events_select arm matches for them, the select
        // finds nothing, and the trigger raises instead of the policy quietly
        // matching no rows. This is the SAME mechanism CLAUDE.md records for
        // visual messaging's vm_members_scope — a non-definer scope-sync
        // trigger silently becomes an access check — and it means docs/19's
        // sd_participants_update_self finding was already blocked in practice
        // by that trigger rather than by the (genuinely bare) policy.
        // 20260915010000's org conjunct here is therefore DEFENCE IN DEPTH, not
        // the closing of a live hole; unlike visual messaging there is no
        // created_by-style carve-out that lets anyone resolve the event anyway,
        // so the trigger blocks uniformly. The assertion accepts either shape
        // and pins the thing that actually matters: the row does not move.
        if (upd.error) {
          expect(
            upd.error.message,
            'the self-update failed for an unexpected reason — expected the scope trigger or an RLS refusal',
          ).toMatch(/Unknown event|row-level security|permission denied/i)
        } else {
          expect(upd.data, 'an ex-org-member updated their own participant row').toEqual([])
        }

        const after = await seatAdmin
          .from('sd_participants')
          .select('checked_in')
          .eq('id', seatSdPartCharlie)
          .single()
        expect(after.data?.checked_in, 'an ex-org-member CHANGED their own participant row').toBe(
          before.data?.checked_in,
        )
      })
    })
  })

  // =========================================================================
  // 6. CI-ORDER GUARD — must be the LAST describe in this block
  // =========================================================================
  describe('CI-ORDER GUARD: this block leaves org_members exactly as it found it', () => {
    it('every membership row is byte-identical to the pre-block snapshot', async () => {
      // .github/workflows/ci.yml runs `pnpm --filter @platform/db test`
      // immediately before `pnpm test:e2e` on the SAME database with NO reset
      // in between. A leaked revocation here breaks e2e DETERMINISTICALLY and
      // looks like an unrelated failure three steps later — the exact shape of
      // the grace/login_events failure fixed 2026-08-20. So the leak is caught
      // HERE, by name, in the suite that caused it.
      //
      // Also note re-adding a member leaves them `pending` since 2026-07-27,
      // which is why the snapshot compares ROLE AND STATUS, not just presence:
      // a restore that silently landed 'pending' would be just as broken as a
      // missing row, and a presence-only check would miss it.
      expect(
        [...seatTouched.keys()],
        'a membership revoked by this block was never restored (org|user keys listed)',
      ).toEqual([])

      const now = await seatSnapshotMembers()
      expect(now, 'org_members differs from the snapshot taken before this block ran').toEqual(seatMembersBaseline)
    })

    it('every module_roles grant is byte-identical to the pre-block snapshot', async () => {
      // Added with 20260915010000, which made this block mutate module_roles
      // as well as org_members. The hazard is identical and arguably worse: a
      // leaked grant revocation would leave a demo student un-enrolled or the
      // demo stylist un-badged, and e2e — running next, on this same database,
      // with no reset — would fail somewhere entirely unrelated. The snapshot
      // includes scope_ref, because a scoped grant restored as global is a
      // WIDER grant wearing the right name and a presence-only check misses it.
      expect(
        [...seatTouchedGrants.keys()],
        'a module-role grant revoked by this block was never restored (org|user|module|role keys listed)',
      ).toEqual([])

      const now = await seatSnapshotGrants()
      expect(now, 'module_roles differs from the snapshot taken before this block ran').toEqual(seatGrantsBaseline)
    })
  })
})

// ---------------------------------------------------------------------------
// SELF-BLOCK (20260910030000) — a member may ban THEMSELVES, and nobody can
// undo it by re-adding them.
//
// WHY THIS BLOCK EXISTS: the migration shipped 2026-09-10 with a parse-check
// and documentation but NO test — found by a handoff audit 2026-09-11. The db
// suite going green said nothing about it, which is exactly the vacuity trap
// docs/03 warns about. Three behaviours were reasoned and never verified:
// that a self-ban takes effect at all, that self-UNBAN stays pinned, and that
// the last-admin guard still catches a sole conversation admin who self-bans.
//
// PRE-MIGRATION each negative behaves differently, so these have teeth:
//   * "the self-ban takes effect"      -> FAILS (old trigger pinned status, so
//                                        the row stays 'active')
//   * "self-unban stays pinned"        -> PASSES (it was pinned before too) —
//                                        this one is a PIN, not a teeth test,
//                                        and is labelled as such.
//   * "sole admin cannot self-ban"     -> PASSES before and after; it guards a
//                                        branch the new carve-out must not have
//                                        opened. Also a PIN.
//
// FIXTURE NOTE, load-bearing: `vm_pin_member`'s FIRST branch returns early for
// anyone with `vm_can_manage` (org admin / vm module admin), bypassing every
// pin. alice is demo-visual's owner, so she can NEVER demonstrate any of this.
// The conversation admin here is charlie, who holds only the vm `member` module
// role — so he is a CONVERSATION admin without being an ORG admin, which is the
// only configuration where the last-admin branch is reachable.
//
// Touches no seeded state: the fixture conversation is created here and
// deleted in afterAll (cascading its seats), leaving demo-visual with no
// conversations exactly as the seed intends.
// ---------------------------------------------------------------------------
describe('visual messaging: a member can BLOCK THEMSELVES, and it sticks (20260910030000)', () => {
  const sbServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''

  let sbAdmin: SupabaseClient
  let sbCharlie: SupabaseClient
  let sbDana: SupabaseClient
  let sbOrg: string
  let sbConvId: string
  let sbCharlieId: string
  let sbDanaId: string

  const sbSeat = async (userId: string) =>
    (
      await sbAdmin
        .from('vm_conversation_members')
        .select('status, role')
        .eq('conversation_id', sbConvId)
        .eq('user_id', userId)
        .single()
    ).data as { status: string; role: string } | null

  beforeAll(async () => {
    if (!sbServiceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set — run `pnpm dev` once')
    sbAdmin = createClient(url, sbServiceKey, { auth: { persistSession: false } })
    sbCharlie = await signIn('charlie@demo.local')
    sbDana = await signIn('dana@demo.local')

    sbOrg = (await sbAdmin.from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    sbCharlieId = await userIdOf('charlie@demo.local')
    sbDanaId = await userIdOf('dana@demo.local')

    const conv = await sbAdmin
      .from('vm_conversations')
      .insert({ org_id: sbOrg, title: 'RLS fixture — self-block', created_by: sbCharlieId })
      .select('id')
      .single()
    if (conv.error) throw new Error(`self-block fixture conversation failed: ${conv.error.message}`)
    sbConvId = conv.data!.id as string

    const layer = await sbAdmin.from('vm_layers').insert({
      org_id: sbOrg,
      conversation_id: sbConvId,
      author_id: sbCharlieId,
      path: 'server-assigned',
      content: { image: { path: `${sbOrg}/${sbConvId}/fixture.png` } },
    })
    if (layer.error) throw new Error(`self-block fixture layer failed: ${layer.error.message}`)

    // charlie = the conversation's ONLY admin, and NOT an org admin (see the
    // header). dana = an ordinary participant, the one who self-bans.
    const seats = await sbAdmin.from('vm_conversation_members').insert([
      { org_id: sbOrg, conversation_id: sbConvId, user_id: sbCharlieId, role: 'admin' },
      { org_id: sbOrg, conversation_id: sbConvId, user_id: sbDanaId, role: 'participant' },
    ])
    if (seats.error) throw new Error(`self-block fixture seats failed: ${seats.error.message}`)
  })

  afterAll(async () => {
    if (sbConvId) await sbAdmin.from('vm_conversations').delete().eq('id', sbConvId)
  })

  it('CONTROL: the fixture is real — dana holds an ACTIVE participant seat and reads the conversation', async () => {
    const seat = await sbSeat(sbDanaId)
    expect(seat?.status, 'dana has no seat — every negative below would be vacuous').toBe('active')
    expect(seat?.role).toBe('participant')

    // Non-emptiness: the layer exists past RLS, and dana can actually read it.
    const raw = await sbAdmin.from('vm_layers').select('id').eq('conversation_id', sbConvId)
    expect(raw.data?.length, 'the fixture layer is missing — a later "reads nothing" proves nothing').toBeGreaterThan(0)

    const seen = await sbDana.from('vm_layers').select('id').eq('conversation_id', sbConvId)
    expect(seen.error).toBeNull()
    expect(seen.data?.length, 'dana cannot read the conversation while ACTIVE — fixture is wrong').toBeGreaterThan(0)
  })

  it('PIN: while ACTIVE, self-promotion is blocked — role stays participant', async () => {
    const res = await sbDana
      .from('vm_conversation_members')
      .update({ role: 'admin' })
      .eq('conversation_id', sbConvId)
      .eq('user_id', sbDanaId)
    expect(res.error).toBeNull()

    const seat = await sbSeat(sbDanaId)
    expect(seat?.role, 'a member promoted themselves — the role pin regressed').toBe('participant')
  })

  it('TEETH: dana bans HERSELF, and the seat really flips to banned', async () => {
    // PRE-MIGRATION this FAILS: the old self-service branch pinned
    // `new.status := old.status` unconditionally, so the row stayed 'active'.
    const res = await sbDana
      .from('vm_conversation_members')
      .update({ status: 'banned' })
      .eq('conversation_id', sbConvId)
      .eq('user_id', sbDanaId)
    expect(res.error, `self-ban was rejected outright: ${JSON.stringify(res.error)}`).toBeNull()

    const seat = await sbSeat(sbDanaId)
    expect(seat?.status, 'the self-ban did not stick — vm_pin_member pinned it back').toBe('banned')
    expect(seat?.role, 'the self-ban changed her role as a side effect').toBe('participant')
  })

  it('TEETH: once self-banned she reads NOTHING, while the seat row SURVIVES', async () => {
    const seen = await sbDana.from('vm_layers').select('id').eq('conversation_id', sbConvId)
    expect(seen.error).toBeNull()
    expect(seen.data ?? [], 'a self-banned member still reads the conversation').toEqual([])

    // The row surviving is the POINT: deleting it (leaving) is what lets an
    // admin re-add you. Banned keeps the block on the record.
    const seat = await sbSeat(sbDanaId)
    expect(seat?.status, 'her seat row vanished — that is "leave", not "block"').toBe('banned')

    // And the control still holds: the layer is there, someone else sees it.
    const stillThere = await sbCharlie.from('vm_layers').select('id').eq('conversation_id', sbConvId)
    expect(stillThere.data?.length, 'nobody can read the layer — she proves nothing by not reading it').toBeGreaterThan(0)
  })

  it('PIN: she cannot LIFT her own ban — and it fails EARLIER than the status pin', async () => {
    // FOUND BY THIS TEST, 2026-09-11, and worth knowing because the migration's
    // own comment describes a different mechanism. A banned member does not
    // reach `vm_pin_member`'s status pin at all: `vm_members_scope`
    // (`vm_sync_from_conversation`, BEFORE INSERT OR UPDATE) re-derives org_id
    // by SELECTing the parent conversation, it is NOT `security definer`, and
    // `vm_conversations_select` no longer matches her once
    // `vm_is_conv_member` is false. So the trigger raises `Unknown conversation`
    // and the UPDATE never lands.
    //
    // The OUTCOME is what the migration wanted, and is in fact stronger — a
    // banned member cannot touch their own row at all. But the guarantee rests
    // on the scope trigger, not on the status pin.
    //
    // THE EXCEPTION THAT MAKES THIS WORTH DOCUMENTING: `vm_conversations_select`
    // also has a `created_by = auth.uid()` arm, so a banned member who CREATED
    // the conversation still resolves it, reaches `vm_pin_member`, and is
    // stopped by the status pin instead. Two different mechanisms depending on
    // who you are — and only the second is the one the migration describes.
    const res = await sbDana
      .from('vm_conversation_members')
      .update({ status: 'active' })
      .eq('conversation_id', sbConvId)
      .eq('user_id', sbDanaId)
    expect(res.error, 'a self-banned member updated her own seat — she should not reach it').not.toBeNull()

    const seat = await sbSeat(sbDanaId)
    expect(seat?.status, 'a member lifted their OWN ban').toBe('banned')
  })

  it('PIN: the SOLE conversation admin cannot self-ban away and orphan the conversation', async () => {
    // charlie is the only admin AND is not an org admin, so he reaches the
    // vm_is_conv_admin branch — where the pre-existing last-admin guard fires.
    // This is the branch the new carve-out must NOT have bypassed.
    const before = await sbSeat(sbCharlieId)
    expect(before?.role, 'fixture: charlie is not the conversation admin').toBe('admin')

    const res = await sbCharlie
      .from('vm_conversation_members')
      .update({ status: 'banned' })
      .eq('conversation_id', sbConvId)
      .eq('user_id', sbCharlieId)
    expect(
      res.error,
      'the sole conversation admin self-banned — the conversation is now unadministrable',
    ).not.toBeNull()

    const after = await sbSeat(sbCharlieId)
    expect(after?.status, 'the sole admin is banned despite the guard').toBe('active')
  })
})

// ---------------------------------------------------------------------------
// THE `for all` SPLIT (20260914010000).
//
// `20260709100000` created five policies in a loop as `for all`, so each USING
// clause was ALSO a read arm — the trap docs/15 recorded on 2026-08-06. The
// split removes that arm. These tests exist because the whole claim is that
// nothing observable changes, and a suite that merely stays green cannot tell
// "the redundancy held" from "this code path was never exercised."
//
// So each test below is paired with a control:
//   * the manager still READS  — controlled by proving she holds NO seat, so
//     the read cannot be coming from conversation membership;
//   * the manager still WRITES — controlled by a non-member failing the same
//     write;
//   * no `cmd = ALL` policy survives — controlled by counting policies on those
//     tables, so an empty result is a fact and not a broken catalog read.
//
// FIXTURE NOTE: alice is demo-visual's ORG OWNER, so `vm_can_manage` is true
// for her and she is the right subject. She is deliberately given NO seat on
// the fixture conversation — that is the entire point, and the control asserts
// it. eve is not a demo-visual member at all and is the outsider control.
// Touches no seeded state: created here, deleted in afterAll, leaving
// demo-visual with no conversations exactly as the seed intends.
// ---------------------------------------------------------------------------
describe('visual messaging: the `for all` split preserves manager reach (20260914010000)', () => {
  const spServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  // Declared per describe block, matching the three other catalog-driven blocks
  // in this file — there is no module-level dbUrl.
  const spDbUrl = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
  const SPLIT_TABLES = [
    'vm_conversations',
    'vm_layers',
    'vm_conversation_members',
    'vm_reactions',
    'vm_flags',
  ]

  let spAdmin: SupabaseClient
  let spAlice: SupabaseClient
  let spEve: SupabaseClient
  let spOrg: string
  let spConvId: string
  let spLayerId: string
  let spCharlieId: string
  let spAliceId: string

  beforeAll(async () => {
    if (!spServiceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set — run `pnpm dev` once')
    spAdmin = createClient(url, spServiceKey, { auth: { persistSession: false } })
    spAlice = await signIn('alice@demo.local')
    spEve = await signIn('eve@demo.local')

    spOrg = (await spAdmin.from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    spCharlieId = await userIdOf('charlie@demo.local')
    spAliceId = await userIdOf('alice@demo.local')

    const conv = await spAdmin
      .from('vm_conversations')
      .insert({ org_id: spOrg, title: 'RLS fixture — for-all split', created_by: spCharlieId })
      .select('id')
      .single()
    if (conv.error) throw new Error(`split fixture conversation failed: ${conv.error.message}`)
    spConvId = conv.data!.id as string

    const layer = await spAdmin
      .from('vm_layers')
      .insert({
        org_id: spOrg,
        conversation_id: spConvId,
        author_id: spCharlieId,
        path: 'server-assigned',
        content: { image: { path: `${spOrg}/${spConvId}/fixture.png` } },
      })
      .select('id')
      .single()
    if (layer.error) throw new Error(`split fixture layer failed: ${layer.error.message}`)
    spLayerId = layer.data!.id as string

    // charlie holds the only seat. alice deliberately holds NONE.
    const seat = await spAdmin
      .from('vm_conversation_members')
      .insert({ org_id: spOrg, conversation_id: spConvId, user_id: spCharlieId, role: 'admin' })
    if (seat.error) throw new Error(`split fixture seat failed: ${seat.error.message}`)
  })

  afterAll(async () => {
    if (spConvId) await spAdmin.from('vm_conversations').delete().eq('id', spConvId)
  })

  it('CONTROL: alice holds NO seat on the fixture conversation', async () => {
    // Without this, every read assertion below would pass for the mundane
    // reason that she is a member — proving nothing about the moderation arm.
    const { data } = await spAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', spConvId)
      .eq('user_id', spAliceId)
      .maybeSingle()
    expect(data, 'alice was seated on the fixture — the read tests below are now vacuous').toBeNull()
  })

  it('a manager still READS a conversation, its layers and its roster with no seat', async () => {
    // The claim the split rests on: vm_can_manage is a strict subset of
    // vm_can_moderate_org, which vm_is_conv_member's second arm admits. If that
    // were false, removing the `for all` read arm would have blinded her here.
    const conv = await spAlice.from('vm_conversations').select('id, title').eq('id', spConvId).maybeSingle()
    expect(conv.data?.id, 'a vm manager lost read of a conversation she does not sit on').toBe(spConvId)

    const layers = await spAlice.from('vm_layers').select('id').eq('conversation_id', spConvId)
    expect(layers.data?.map((l) => l.id), 'a vm manager lost read of the layers').toContain(spLayerId)

    const roster = await spAlice.from('vm_conversation_members').select('user_id').eq('conversation_id', spConvId)
    expect(roster.data?.map((m) => m.user_id), 'a vm manager lost read of the roster').toContain(spCharlieId)
  })

  it('CONTROL: an outsider reads nothing of the same conversation', async () => {
    // Proves the reads above are the moderation arm and not "anyone can read".
    // eve is a platform user who is not a demo-visual member at all.
    const conv = await spEve.from('vm_conversations').select('id').eq('id', spConvId).maybeSingle()
    expect(conv.data, 'a non-member of demo-visual can read the conversation').toBeNull()

    const layers = await spEve.from('vm_layers').select('id').eq('conversation_id', spConvId)
    expect(layers.data ?? [], 'a non-member of demo-visual can read the layers').toEqual([])
  })

  it('a manager still WRITES — update and delete authority survived the split verbatim', async () => {
    const renamed = await spAlice
      .from('vm_conversations')
      .update({ title: 'RLS fixture — renamed by manager' })
      .eq('id', spConvId)
      .select('title')
      .single()
    expect(renamed.error, `a vm manager lost UPDATE: ${renamed.error?.message}`).toBeNull()
    expect(renamed.data?.title).toBe('RLS fixture — renamed by manager')

    // DELETE authority, exercised on a row the manager creates so the fixture
    // conversation survives for the assertions above.
    const reaction = await spAlice
      .from('vm_reactions')
      .insert({ org_id: spOrg, conversation_id: spConvId, layer_id: spLayerId, user_id: spAliceId, kind: 'heart' })
      .select('id')
      .single()
    expect(reaction.error, `a vm manager lost INSERT: ${reaction.error?.message}`).toBeNull()

    const gone = await spAlice.from('vm_reactions').delete().eq('id', reaction.data!.id)
    expect(gone.error, `a vm manager lost DELETE: ${gone.error?.message}`).toBeNull()
  })

  it('CONTROL: the outsider cannot perform the same write', async () => {
    const blocked = await spEve
      .from('vm_conversations')
      .update({ title: 'outsider rename' })
      .eq('id', spConvId)
      .select('title')
    expect(blocked.data ?? [], 'a non-member of demo-visual updated the conversation').toEqual([])
  })

  it('RATCHET: no `for all` policy survives on the five split tables', async () => {
    // The trap itself, machine-checked. A future migration re-introducing a
    // `for all` on any of these silently restores a read arm that the next
    // narrowing of moderation would then be unable to close — exactly how
    // docs/20's v1 and v2 failed.
    const sql = postgres(spDbUrl, { prepare: false, max: 1 })
    try {
      const rows = await sql<{ tablename: string; policyname: string }[]>`
        select tablename, policyname
        from pg_policies
        where schemaname = 'public'
          and tablename = any(${SPLIT_TABLES})
          and cmd = 'ALL'
          -- PERMISSIVE only: the trap is a USING that GRANTS a read. A RESTRICTIVE
          -- policy can only take access away, so a restrictive FOR ALL is never a
          -- read arm (e.g. real view-as's <table>_no_view_as, 20261116010000).
          and permissive = 'PERMISSIVE'
      `
      expect(
        rows.map((r) => `${r.tablename}.${r.policyname}`),
        'a `for all` policy is back on a vm table — its USING is a read arm again (20260914010000)',
      ).toEqual([])

      // CONTROL: the query really can see these tables' policies, so the empty
      // result is a fact about `cmd = ALL` and not a broken catalog read.
      const [row] = await sql<{ count: number }[]>`
        select count(*)::int as count
        from pg_policies
        where schemaname = 'public' and tablename = any(${SPLIT_TABLES})
      `
      expect(row!.count, 'pg_policies returned nothing for the vm tables — the assertion above is vacuous').toBeGreaterThan(
        15,
      )
    } finally {
      await sql.end()
    }
  })
})

// ---------------------------------------------------------------------------
// THE LAST CONVERSATION ADMIN CANNOT LEAVE (20260914020000), docs/20 §8.2 —
// and the SELF-BLOCK LEAK through addMember's duplicate key, docs/20 §28.2.
//
// `vm_pin_member` already refused to let the last admin be DEMOTED or BANNED
// away, but it is bound BEFORE UPDATE only and no DELETE trigger existed, while
// `vm_members_delete_self` permits the self-DELETE. So the one transition the
// pin exists to prevent was reachable by leaving instead of demoting.
//
// FIXTURE NOTE, load-bearing twice over: the new guard returns early for anyone
// with `vm_can_manage`, exactly as the pin's first branch does. alice is
// demo-visual's ORG OWNER, so she can never demonstrate the refusal — she is
// used here only to prove the MANAGER ESCAPE. charlie holds the vm `member`
// module role and is not an org admin, so he is the only configuration in which
// the floor is reachable.
//
// Touches no seeded state: conversations are created here and deleted in
// afterAll, leaving demo-visual with none, exactly as the seed intends.
// ---------------------------------------------------------------------------
describe('visual messaging: the last conversation admin cannot LEAVE (20260914020000)', () => {
  const laServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''

  let laAdmin: SupabaseClient
  let laCharlie: SupabaseClient
  let laDana: SupabaseClient
  let laAlice: SupabaseClient
  let laOrg: string
  let laCharlieId: string
  let laDanaId: string
  const laConvIds: string[] = []

  // A fresh conversation whose ONLY active admin seat is charlie's.
  const laMakeConv = async (title: string) => {
    const conv = await laAdmin
      .from('vm_conversations')
      .insert({ org_id: laOrg, title, created_by: laCharlieId })
      .select('id')
      .single()
    if (conv.error) throw new Error(`fixture conversation failed: ${conv.error.message}`)
    const id = conv.data!.id as string
    laConvIds.push(id)
    const seat = await laAdmin
      .from('vm_conversation_members')
      .insert({ org_id: laOrg, conversation_id: id, user_id: laCharlieId, role: 'admin' })
    if (seat.error) throw new Error(`fixture seat failed: ${seat.error.message}`)
    return id
  }

  beforeAll(async () => {
    if (!laServiceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set — run `pnpm dev` once')
    laAdmin = createClient(url, laServiceKey, { auth: { persistSession: false } })
    laCharlie = await signIn('charlie@demo.local')
    laDana = await signIn('dana@demo.local')
    laAlice = await signIn('alice@demo.local')

    laOrg = (await laAdmin.from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    laCharlieId = await userIdOf('charlie@demo.local')
    laDanaId = await userIdOf('dana@demo.local')
  })

  afterAll(async () => {
    for (const id of laConvIds) await laAdmin.from('vm_conversations').delete().eq('id', id)
  })

  it('CONTROL: charlie really holds the sole ACTIVE admin seat, and is NOT a manager', async () => {
    // Both halves matter. Without the first, the refusal below could be about
    // some other row; without the second, the manager escape would explain it.
    const conv = await laMakeConv('RLS fixture — last admin control')
    const { data: admins } = await laAdmin
      .from('vm_conversation_members')
      .select('user_id, role, status')
      .eq('conversation_id', conv)
      .eq('role', 'admin')
      .eq('status', 'active')
    expect(admins?.map((a) => a.user_id), 'the fixture does not have charlie as sole admin').toEqual([laCharlieId])

    const { data: orgSeat } = await laAdmin
      .from('org_members')
      .select('role')
      .eq('org_id', laOrg)
      .eq('user_id', laCharlieId)
      .single()
    expect(orgSeat?.role, 'charlie is an org admin — the manager escape would explain the refusal').toBe('member')
  })

  it('the sole conversation admin cannot delete their own seat', async () => {
    const conv = await laMakeConv('RLS fixture — sole admin leaves')
    const { error } = await laCharlie
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', laCharlieId)
    expect(error?.message ?? '', 'the sole conversation admin left and orphaned the conversation').toContain(
      'at least one admin',
    )

    const { data: still } = await laAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
      .eq('user_id', laCharlieId)
      .maybeSingle()
    expect(still?.user_id, 'the seat is gone despite the refusal').toBe(laCharlieId)
  })

  it('CONTROL: a NON-admin seat still leaves freely — the guard is narrow', async () => {
    // Proves the refusal above is about the admin floor and not about DELETE.
    const conv = await laMakeConv('RLS fixture — participant leaves')
    const seat = await laAdmin
      .from('vm_conversation_members')
      .insert({ org_id: laOrg, conversation_id: conv, user_id: laDanaId, role: 'participant' })
    expect(seat.error, `fixture participant seat failed: ${seat.error?.message}`).toBeNull()

    const { error } = await laDana
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', laDanaId)
    expect(error, `an ordinary participant can no longer leave: ${error?.message}`).toBeNull()
  })

  it('the founder’s remedy works: transfer adminship first, then leave', async () => {
    // docs/20 §8.2 — "transfer adminship before leaving, as Google Docs
    // requires". If this failed, the guard would be a trap with no exit.
    const conv = await laMakeConv('RLS fixture — transfer then leave')
    const promoted = await laAdmin
      .from('vm_conversation_members')
      .insert({ org_id: laOrg, conversation_id: conv, user_id: laDanaId, role: 'admin' })
    expect(promoted.error, `fixture second admin failed: ${promoted.error?.message}`).toBeNull()

    const { error } = await laCharlie
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', laCharlieId)
    expect(error, `the outgoing admin cannot leave even after transferring: ${error?.message}`).toBeNull()
  })

  it('the MANAGER ESCAPE holds — a vm manager may still remove the last admin', async () => {
    // Mirrors vm_pin_member's first branch verbatim. A manager is who repairs
    // an orphaned conversation, so refusing them here would be a new and
    // inconsistent restriction.
    const conv = await laMakeConv('RLS fixture — manager removes last admin')
    const { error } = await laAlice
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', laCharlieId)
    expect(error, `the manager escape is gone: ${error?.message}`).toBeNull()
  })

  it('THE CASCADE ESCAPE: deleting a conversation whose sole admin is seated still works', async () => {
    // The bug this guard deliberately does NOT inherit from
    // org_members_guard_last_admin, where the same shape makes deleting an ORG
    // impossible (docs/20 §29). Without the escape this raises.
    const conv = await laMakeConv('RLS fixture — cascade')
    const { error } = await laAdmin.from('vm_conversations').delete().eq('id', conv)
    expect(error, `deleting a conversation now trips the last-admin guard: ${error?.message}`).toBeNull()

    const { data: seats } = await laAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
    expect(seats ?? [], 'the cascade left seats behind').toEqual([])
  })

  it('SELF-BLOCK LEAK: a re-add attempt on a banned seat raises 23505, which addMember must swallow', async () => {
    // docs/20 §28.2. Self-block KEEPS the seat and flips it to 'banned' — that
    // persistence is the mechanism. So re-adding hits the unique constraint,
    // and surfacing that error told the admin the person had a row, i.e. that
    // they blocked them rather than left. addMember now ignores code 23505
    // specifically; this asserts the code it keys on is really what Postgres
    // returns, so the branch cannot silently stop matching.
    const conv = await laMakeConv('RLS fixture — self-block re-add')
    const seat = await laAdmin
      .from('vm_conversation_members')
      .insert({ org_id: laOrg, conversation_id: conv, user_id: laDanaId, role: 'participant' })
    expect(seat.error, `fixture seat failed: ${seat.error?.message}`).toBeNull()

    const banned = await laDana
      .from('vm_conversation_members')
      .update({ status: 'banned' })
      .eq('conversation_id', conv)
      .eq('user_id', laDanaId)
      .select('status')
      .single()
    expect(banned.data?.status, 'dana could not self-block — the fixture is wrong').toBe('banned')

    const readd = await laAdmin
      .from('vm_conversation_members')
      .insert({ org_id: laOrg, conversation_id: conv, user_id: laDanaId, role: 'participant' })
    expect(readd.error?.code, 'the re-add no longer returns 23505 — addMember’s guard stops matching').toBe('23505')

    // CONTROL: the ban really survived the attempt, which is the property the
    // whole mechanism rests on.
    const { data: after } = await laAdmin
      .from('vm_conversation_members')
      .select('status')
      .eq('conversation_id', conv)
      .eq('user_id', laDanaId)
      .single()
    expect(after?.status, 'a re-add lifted the self-block').toBe('banned')
  })

  it('THE USER-DELETION CASCADE: deleting a user who is a sole conversation admin still works', async () => {
    // The defect the adversarial review found in the first draft, which tested
    // `not exists(vm_conversations)` instead of pg_trigger_depth(). That covered
    // only ONE of this table's three ON DELETE CASCADE parents. Deleting a USER
    // still raised, because vm_conversations.created_by is SET NULL (so the
    // conversation survives) while the seat cascades — reproducing the
    // org_members bug one foreign key over, on the exact path docs/21 is
    // planning to build.
    const { data: created, error: createErr } = await laAdmin.auth.admin.createUser({
      email: `soleadmin-${Date.now()}@demo.local`,
      password: 'password123',
      email_confirm: true,
    })
    expect(createErr, `fixture user creation failed: ${createErr?.message}`).toBeNull()
    const doomedId = created!.user!.id
    const conv = await laMakeConv('RLS fixture — user deletion cascade')

    // The doomed user must be a REAL active org member, not merely a seat
    // holder. ADDED 2026-09-22 with 20260922030000: before that migration the
    // floor counted any active admin seat, so a freshly-created user who had
    // never joined demo-visual could take the handover — this fixture was
    // quietly relying on a seat that confers no authority at all, which is the
    // exact defect that migration closes. Without this row the handover below
    // is (correctly) refused. The org seat cascades away with the user, so
    // nothing is left behind.
    const orgSeat = await laAdmin
      .from('org_members')
      .insert({ org_id: laOrg, user_id: doomedId, role: 'member', status: 'active' })
    expect(orgSeat.error, `fixture org membership failed: ${orgSeat.error?.message}`).toBeNull()
    // ...and must hold the visual-messaging ROLE. ADDED 2026-10-15 with
    // 20261015010000, for the same reason one dimension further: the floor now
    // counts only seats whose holder holds the module role, so without this
    // grant the handover is (correctly) refused. Cascades away with the user.
    const roleGrant = await laAdmin
      .from('module_roles')
      .insert({ org_id: laOrg, user_id: doomedId, module_key: 'visual-messaging', role: 'member' })
    expect(roleGrant.error, `fixture vm role failed: ${roleGrant.error?.message}`).toBeNull()

    // Make the doomed user the SOLE admin. Order matters and the first draft of
    // this test got it wrong in an instructive way: it deleted charlie's seat
    // FIRST and ignored the result, so the new guard refused that delete (he
    // was the last admin at that moment), charlie stayed, and the assertion
    // below failed against a conversation that still had two admins. An
    // unchecked `await` manufacturing a confident wrong answer — the exact trap
    // docs/03's test-discipline section records.
    const seat = await laAdmin
      .from('vm_conversation_members')
      .insert({ org_id: laOrg, conversation_id: conv, user_id: doomedId, role: 'admin' })
    expect(seat.error, `fixture second admin failed: ${seat.error?.message}`).toBeNull()

    const removeCharlie = await laAdmin
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', laCharlieId)
    expect(removeCharlie.error, `could not hand over to the doomed user: ${removeCharlie.error?.message}`).toBeNull()

    const { data: admins } = await laAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
    expect(admins?.map((a) => a.user_id), 'the doomed user is not the sole seat holder').toEqual([doomedId])

    const { error: delErr } = await laAdmin.auth.admin.deleteUser(doomedId)
    expect(delErr, `deleting a user now trips the last-admin guard: ${delErr?.message}`).toBeNull()

    const { data: seats } = await laAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
    expect(seats ?? [], 'the user cascade left the seat behind').toEqual([])
  })

  it('a conversation admin may remove ANOTHER admin while the floor still holds', async () => {
    // Exercises vm_members_delete_admin rather than vm_members_delete_self.
    // Note the REFUSAL direction is not reachable through this policy: removing
    // "the last admin" as a conversation admin means removing yourself, which
    // routes through delete_self and is the test above. Stated so the gap is
    // known rather than assumed covered.
    const conv = await laMakeConv('RLS fixture — admin removes admin')
    const second = await laAdmin
      .from('vm_conversation_members')
      .insert({ org_id: laOrg, conversation_id: conv, user_id: laDanaId, role: 'admin' })
    expect(second.error, `fixture second admin failed: ${second.error?.message}`).toBeNull()

    const { error } = await laCharlie
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', laDanaId)
    expect(error, `an admin can no longer remove a co-admin: ${error?.message}`).toBeNull()

    const { data: left } = await laAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
      .eq('role', 'admin')
    expect(left?.map((r) => r.user_id), 'the wrong admin was removed').toEqual([laCharlieId])
  })
})

// ---------------------------------------------------------------------------
// THE LAST-ADMIN FLOOR COUNTS ONLY SEATS THAT CONFER ADMINSHIP (20260922030000)
// — docs/19's STILL-OPEN item 2.
//
// Since 20260910040000 a module roster seat confers nothing once its holder
// stops being an active org member. The floor never learned that: it counted
// any `role='admin' and status='active'` seat, so a DEPARTED admin propped the
// floor open and let the only EFFECTIVE admin leave — orphaning the very
// conversation the guard exists to protect.
//
// FIXTURE CHOICE, and it is the load-bearing one: **bob@demo.local holds no
// org_members row in demo-visual at all** (alice/charlie/dana are its only
// members), so `is_org_member` is false for him — the identical predicate state
// as someone whose seat was removed by `removeOrgMember`. One test below does
// perform the literal departure (deleting dana's org seat and restoring it) so
// the transition itself is proven, not just the end state.
//
// NON-VACUITY, asserted rather than assumed: the first test proves the OLD
// predicate WOULD have counted bob's seat. Without that, every refusal below
// could be passing for some unrelated reason and nobody would notice.
// ---------------------------------------------------------------------------
describe('visual messaging: a departed admin no longer holds the floor open (20260922030000)', () => {
  const afServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''

  let afAdmin: SupabaseClient
  let afCharlie: SupabaseClient
  let afAlice: SupabaseClient
  let afOrg: string
  let afCharlieId: string
  let afBobId: string
  let afDanaId: string
  const afConvIds: string[] = []

  // A conversation whose admin seats are charlie (an ACTIVE org member) plus
  // whichever extra holders are named — by default bob, the orphan.
  const afMakeConv = async (title: string, extraAdmins: string[] = []) => {
    const conv = await afAdmin
      .from('vm_conversations')
      .insert({ org_id: afOrg, title, created_by: afCharlieId })
      .select('id')
      .single()
    if (conv.error) throw new Error(`fixture conversation failed: ${conv.error.message}`)
    const id = conv.data!.id as string
    afConvIds.push(id)
    const rows = [afCharlieId, ...extraAdmins].map((uid) => ({
      org_id: afOrg,
      conversation_id: id,
      user_id: uid,
      role: 'admin',
      status: 'active',
    }))
    const seats = await afAdmin.from('vm_conversation_members').insert(rows)
    if (seats.error) throw new Error(`fixture seats failed: ${seats.error.message}`)
    return id
  }

  beforeAll(async () => {
    if (!afServiceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set — run `pnpm dev` once')
    afAdmin = createClient(url, afServiceKey, { auth: { persistSession: false } })
    afCharlie = await signIn('charlie@demo.local')
    afAlice = await signIn('alice@demo.local')
    afOrg = (await afAdmin.from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    afCharlieId = await userIdOf('charlie@demo.local')
    afBobId = await userIdOf('bob@demo.local')
    afDanaId = await userIdOf('dana@demo.local')
  })

  afterAll(async () => {
    for (const id of afConvIds) await afAdmin.from('vm_conversations').delete().eq('id', id)
  })

  it('CONTROL: bob is NOT an org member, yet the OLD predicate would have counted his seat', async () => {
    // Both halves are the non-vacuity guard for this whole block. The first
    // establishes that bob's seat is genuinely orphaned; the second proves the
    // tests below would have PASSED (i.e. the leave would have succeeded)
    // before this migration, so a green result here means something.
    const conv = await afMakeConv('RLS fixture — floor control', [afBobId])

    const { data: orgSeat } = await afAdmin
      .from('org_members')
      .select('status')
      .eq('org_id', afOrg)
      .eq('user_id', afBobId)
      .maybeSingle()
    expect(orgSeat, 'bob has an org seat in demo-visual — he is not an orphan and this block is void').toBeNull()

    const { data: oldPredicate } = await afAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
      .eq('role', 'admin')
      .eq('status', 'active')
    expect(
      oldPredicate?.map((r) => r.user_id).sort(),
      'the fixture does not have two active admin seats — the old floor would not have been propped open',
    ).toEqual([afCharlieId, afBobId].sort())
  })

  it('THE BUG: the only EFFECTIVE admin cannot leave while a DEPARTED admin is seated', async () => {
    // Before 20260922030000 this DELETE succeeded, leaving a conversation whose
    // sole remaining "admin" could not administer it.
    const conv = await afMakeConv('RLS fixture — orphan props the floor', [afBobId])
    const { error } = await afCharlie
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', afCharlieId)
    expect(
      error?.message ?? '',
      'the effective last admin left; a departed admin is still propping the floor open',
    ).toContain('at least one admin')

    const { data: still } = await afAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
      .eq('user_id', afCharlieId)
      .maybeSingle()
    expect(still?.user_id, 'the seat is gone despite the refusal').toBe(afCharlieId)
  })

  it('THE BUG, UPDATE path: the only EFFECTIVE admin cannot self-demote either', async () => {
    // vm_pin_member's floor, the sibling of the DELETE guard. Same defect, same
    // fix — the two must not diverge.
    const conv = await afMakeConv('RLS fixture — orphan props the floor (update)', [afBobId])
    const { error } = await afCharlie
      .from('vm_conversation_members')
      .update({ role: 'participant' })
      .eq('conversation_id', conv)
      .eq('user_id', afCharlieId)
    expect(error?.message ?? '', 'the effective last admin demoted himself').toContain('at least one admin')

    const { data: after } = await afAdmin
      .from('vm_conversation_members')
      .select('role')
      .eq('conversation_id', conv)
      .eq('user_id', afCharlieId)
      .single()
    expect(after?.role, 'the demotion landed despite the refusal').toBe('admin')
  })

  it('CONTROL: a REAL co-admin still opens the floor — the guard did not simply seize up', async () => {
    // The opposite failure. If the conjunct were wrong, EVERY admin would be
    // trapped and the tests above would pass for the wrong reason.
    const conv = await afMakeConv('RLS fixture — real co-admin', [afDanaId])
    const { error } = await afCharlie
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', afCharlieId)
    expect(error, `a real second admin no longer opens the floor: ${error?.message}`).toBeNull()
  })

  it('THE LITERAL DEPARTURE: dana leaving the ORG closes the floor she was holding open', async () => {
    // The scenario docs/19 describes, performed rather than simulated: two real
    // admins, one of them then leaves the org exactly as removeOrgMember does
    // (apps/web/lib/org-members.ts:89-92 — a single delete that cascades to
    // nothing), and the other is thereby trapped.
    const conv = await afMakeConv('RLS fixture — dana departs', [afDanaId])

    // Before: dana counts, so charlie may leave. Proven by the CONTROL above,
    // so here we go straight to the departure.
    const { data: danaSeat } = await afAdmin
      .from('org_members')
      .select('role, status')
      .eq('org_id', afOrg)
      .eq('user_id', afDanaId)
      .single()
    expect(danaSeat?.status, 'dana is not an active member to begin with — fixture is wrong').toBe('active')
    // Since 20261204030000 (founder 2026-12-04) removing the seat also removes
    // dana's module_roles in this org; snapshot them to restore below.
    const { data: danaGrants } = await afAdmin
      .from('module_roles')
      .select('org_id, user_id, module_key, role, scope_ref')
      .eq('org_id', afOrg)
      .eq('user_id', afDanaId)
    expect((danaGrants ?? []).length, 'CONTROL: dana holds her seeded vm role before the departure').toBeGreaterThan(0)

    try {
      const removed = await afAdmin
        .from('org_members')
        .delete()
        .eq('org_id', afOrg)
        .eq('user_id', afDanaId)
      expect(removed.error, `could not remove dana from the org: ${removed.error?.message}`).toBeNull()
      // Re-create her seatless vm grant (review 2026-12-04) so the floor closes
      // because her MEMBERSHIP ended, not because the role went with it.
      const re = await afAdmin.from('module_roles').insert(danaGrants ?? [])
      expect(re.error, `could not re-create dana's seatless grant: ${re.error?.message}`).toBeNull()

      const { error } = await afCharlie
        .from('vm_conversation_members')
        .delete()
        .eq('conversation_id', conv)
        .eq('user_id', afCharlieId)
      expect(
        error?.message ?? '',
        'dana left the org and her dead seat still lets charlie orphan the conversation',
      ).toContain('at least one admin')
    } finally {
      // Restore unconditionally: every later test in this file assumes the
      // seeded demo-visual roster. A failure above must not cascade.
      await afAdmin
        .from('org_members')
        .upsert(
          { org_id: afOrg, user_id: afDanaId, role: danaSeat?.role ?? 'member', status: 'active' },
          { onConflict: 'org_id,user_id' },
        )
      const back = await afAdmin
        .from('module_roles')
        .upsert(danaGrants ?? [], { onConflict: 'org_id,user_id,module_key,role,scope_ref', ignoreDuplicates: true })
      expect(back.error, `dana's vm grant restore failed — later tests will misbehave: ${back.error?.message}`).toBeNull()
    }
    const { data: danaGrantsAfter } = await afAdmin
      .from('module_roles')
      .select('role')
      .eq('org_id', afOrg)
      .eq('user_id', afDanaId)
    expect(danaGrantsAfter?.length, 'dana\'s vm grants were not restored').toBe((danaGrants ?? []).length)

    const { data: restored } = await afAdmin
      .from('org_members')
      .select('status')
      .eq('org_id', afOrg)
      .eq('user_id', afDanaId)
      .maybeSingle()
    expect(restored?.status, 'dana was not restored to demo-visual — later tests will misbehave').toBe('active')
  })

  it('THE DEPARTED ADMIN MAY STILL DROP THEIR OWN DEAD SEAT — step 3 and step 4 agree', async () => {
    // The guard asks two questions: "is this seat holding the floor?" and "is
    // there another?". Both now use the same definition. If only the second had
    // been fixed, bob would be newly REFUSED here — trapped holding a seat that
    // grants him nothing, in a conversation he cannot even read. Removing a
    // seat that does not count can never take the floor from 1 to 0, so that
    // refusal would be pure friction. Reachable because vm_members_delete_self
    // is a bare `user_id = auth.uid()` with no org conjunct.
    //
    // MEASURED: this test passes against the PRE-migration bodies too (bob's
    // seat counted then, and charlie's seat kept the floor either way), so it
    // does not prove the fix — it guards against a half-fix that touched only
    // step 4. Recorded so a future reader does not mistake it for a bug test.
    const conv = await afMakeConv('RLS fixture — orphan drops own seat', [afBobId])
    const bob = await signIn('bob@demo.local')
    const { error } = await bob
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', afBobId)
    expect(error, `a departed member is trapped holding a dead seat: ${error?.message}`).toBeNull()

    const { data: left } = await afAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
    expect(left?.map((r) => r.user_id), 'the wrong seat went').toEqual([afCharlieId])
  })

  it('a BANNED seat still carrying role=admin is skipped, not counted', async () => {
    // Named by the adversarial review of 20260922030000: the helper folds in
    // `status = 'active'` on the seat being CHANGED, where the old branch test
    // was `old.role = 'admin'` alone. Such a seat never satisfied
    // vm_is_conv_admin, so it never counted toward the floor — asserting it
    // here so the behaviour is pinned rather than argued in a comment.
    //
    // MEASURED: also passes against the PRE-migration bodies (a banned seat
    // failed the old `status = 'active'` test as well), so this pins semantics
    // rather than proving the fix.
    const conv = await afMakeConv('RLS fixture — banned admin seat', [afDanaId])
    const ban = await afAdmin
      .from('vm_conversation_members')
      .update({ status: 'banned' })
      .eq('conversation_id', conv)
      .eq('user_id', afDanaId)
      .select('status')
      .single()
    expect(ban.data?.status, 'fixture could not ban dana’s seat').toBe('banned')

    // dana's seat is role=admin but banned, so it does not count: charlie is
    // now the only floor-holder and must be refused.
    const { error } = await afCharlie
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', afCharlieId)
    expect(error?.message ?? '', 'a banned admin seat is still holding the floor open').toContain('at least one admin')
  })

  it('THE MANAGER ESCAPE still holds with an orphaned admin seated', async () => {
    // A vm manager is who REPAIRS an orphaned conversation, so this guard must
    // never block them — alice is demo-visual's org owner.
    const conv = await afMakeConv('RLS fixture — manager escape with orphan', [afBobId])
    const { error } = await afAlice
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', afCharlieId)
    expect(error, `the manager escape is gone: ${error?.message}`).toBeNull()
  })

  it('THE CASCADE ESCAPE still holds: the conversation can be deleted with an orphan seated', async () => {
    // pg_trigger_depth() > 1. If the new helper had been placed ahead of the
    // depth test, deleting a conversation would start raising again — the
    // org_members bug 20260914020000 was written to avoid.
    const conv = await afMakeConv('RLS fixture — cascade with orphan', [afBobId])
    const { error } = await afAdmin.from('vm_conversations').delete().eq('id', conv)
    expect(error, `deleting a conversation now trips the floor guard: ${error?.message}`).toBeNull()

    const { data: seats } = await afAdmin
      .from('vm_conversation_members')
      .select('user_id')
      .eq('conversation_id', conv)
    expect(seats ?? [], 'the cascade left seats behind').toEqual([])
  })

  it('A MULTI-ROW DELETE cannot remove both effective admins in one statement', async () => {
    // The guard fires per row, and a BEFORE trigger sees the rows the same
    // statement has already deleted — so the second row's check finds no
    // surviving floor-holder and raises. Worth pinning because the new helper
    // is a STABLE function rather than an inline subquery, and if it ever
    // stopped seeing in-statement deletions this would silently start passing.
    const conv = await afMakeConv('RLS fixture — multi-row delete', [afDanaId])
    const { error } = await afAdmin
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('role', 'admin')
    expect(error?.message ?? '', 'both admins were removed in one statement').toContain('at least one admin')

    // CONTROL: the same statement shape removing only ONE of them succeeds, so
    // the refusal above is about the floor and not about multi-row deletes.
    const ok = await afAdmin
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', afDanaId)
    expect(ok.error, `a single-seat delete was refused too: ${ok.error?.message}`).toBeNull()
  })
})


// ---------------------------------------------------------------------------
// THE EMAIL SLICE (docs/22, 2026-09-17). `profiles.email` is deleted;
// `auth.users` is the single source of truth, reached only through SECURITY
// DEFINER functions.
//
// The column-level facts (what `profiles` still has, who may read `auth.users`,
// which functions are allow-listed) live in `profiles-public-columns.test.ts`.
// THIS block is the BEHAVIOURAL half: each definer exercised through a real
// signed-in session, with its NEGATIVE case, because a definer's whole value is
// the authority test inside it and only a real session exercises that.
//
// Three of these cases exist because an adversarial reviewer found the defect
// on 2026-09-17 and it was then reproduced by hand; each is marked.
// ---------------------------------------------------------------------------
describe('the email slice: addresses are reachable only through definers (docs/22)', () => {
  let owner: SupabaseClient
  let visualOrgId: string
  let pstOrgId: string
  let charlieUserId: string

  beforeAll(async () => {
    owner = await signIn('owner@demo.local')
    visualOrgId = (await alice.from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    pstOrgId = (await alice.from('orgs').select('id').eq('slug', 'platform-self-test').single()).data!.id as string
    charlieUserId = await userIdOf('charlie@demo.local')
  })

  it('superadmin_user_emails: the superadmin reads an address; nobody else does', async () => {
    const su = await owner.rpc('superadmin_user_emails', { target_user_ids: [charlieUserId] })
    expect(su.data?.[0]?.email, 'the superadmin must still be able to read an address').toBe('charlie@demo.local')

    // An ORG ADMIN is not a superadmin. This is the case that would silently
    // widen if the definer trusted its caller instead of checking.
    const asAdmin = await alice.rpc('superadmin_user_emails', { target_user_ids: [charlieUserId] })
    expect(asAdmin.data ?? []).toEqual([])

    // And the subject himself gets nothing — the function is not a self-read.
    const charlie = await signIn('charlie@demo.local')
    expect((await charlie.rpc('superadmin_user_emails', { target_user_ids: [charlieUserId] })).data ?? []).toEqual([])
  })

  it('find_module_peer: resolves only an ACTIVE member of the named org, and never a name', async () => {
    const inOrg = await alice.rpc('find_module_peer', { check_org_id: visualOrgId, target_email: 'charlie@demo.local' })
    expect(inOrg.data, 'a real co-member must resolve, or the three module resolvers are broken').toBe(charlieUserId)

    // Case and whitespace: the app lowercases today, but the bound belongs in
    // the database, not in three call sites.
    const messy = await alice.rpc('find_module_peer', {
      check_org_id: visualOrgId,
      target_email: '  CHARLIE@Demo.Local ',
    })
    expect(messy.data).toBe(charlieUserId)

    // THE ORACLE IS CLOSED (docs/22 §3 R5). Before the slice, the lookup and
    // the org check were separate, so the app raised two DIFFERENT errors and
    // the second told the caller that an address exists on the platform but is
    // not in their org. Both cases must now be indistinguishable.
    const outsideOrg = await alice.rpc('find_module_peer', {
      check_org_id: visualOrgId,
      target_email: 'bob@demo.local',
    })
    const noAccount = await alice.rpc('find_module_peer', {
      check_org_id: visualOrgId,
      target_email: 'nobody-at-all@demo.local',
    })
    expect(outsideOrg.data).toBeNull()
    expect(noAccount.data).toBeNull()
    expect(outsideOrg.error).toEqual(noAccount.error)

    // A non-member of the org resolves nothing at all — is_org_member is the
    // caller gate.
    expect((await bob.rpc('find_module_peer', { check_org_id: visualOrgId, target_email: 'charlie@demo.local' })).data)
      .toBeNull()
  })

  it('find_module_peer FAILS CLOSED when one address matches two accounts (review A, 2026-09-17)', async () => {
    // `auth.users`' email uniqueness is PARTIAL (`WHERE is_sso_user = false`),
    // so two accounts may legitimately share one address. A SQL function
    // declared to return a SCALAR over a two-row query does not raise — it
    // silently returns the first. Minting a module seat for an ARBITRARY one of
    // two accounts is a wrong PRODUCT outcome, not an error, so the function
    // returns NULL unless the match is unique.
    //
    // The collision is manufactured through an owner connection inside a
    // transaction that is ALWAYS rolled back; nothing is left behind.
    const sql = postgres(ownerDbUrl, { prepare: false, max: 1 })
    const dupId = '00000000-0000-4000-8000-0000000000dd'
    let ambiguous: string | null = 'not-run'
    let unique: string | null = 'not-run'
    try {
      await sql
        .begin(async (tx) => {
          const aliceId = await (async () => (await tx`select id from auth.users where email='alice@demo.local'`)[0]!.id)()
          await tx.unsafe(
            `insert into auth.users (id, instance_id, email, is_sso_user, aud, role)
             values ('${dupId}','00000000-0000-0000-0000-000000000000','charlie@demo.local',true,'authenticated','authenticated')`,
          )
          await tx.unsafe(
            `insert into public.org_members (org_id, user_id, role, status)
             values ('${visualOrgId}','${dupId}','member','active')`,
          )
          const callAsAlice = async () => {
            await tx.unsafe('set local role authenticated')
            await tx.unsafe(`select set_config('request.jwt.claims','{"sub":"${aliceId}","role":"authenticated"}',true)`)
            const r = await tx`select public.find_module_peer(${visualOrgId}::uuid, 'charlie@demo.local') as v`
            await tx.unsafe('reset role')
            return (r[0]!.v as string | null) ?? null
          }
          ambiguous = await callAsAlice()

          // CONTROL: remove the duplicate and the IDENTICAL call resolves — so
          // the null above is the guard firing, not a broken call.
          await tx.unsafe(`delete from public.org_members where user_id='${dupId}'`)
          await tx.unsafe(`delete from auth.users where id='${dupId}'`)
          unique = await callAsAlice()
          throw new Error('ROLLBACK_ON_PURPOSE')
        })
        .catch((e: Error) => {
          if (e.message !== 'ROLLBACK_ON_PURPOSE') throw e
        })

      expect(ambiguous, 'an ambiguous address must resolve to NOTHING, never to an arbitrary account').toBeNull()
      expect(unique, 'CONTROL: a unique address still resolves').toBe(charlieUserId)

      // And the fixture really is gone.
      const left = await sql`select count(*)::int as n from auth.users where id = ${dupId}`
      expect(left[0]!.n, 'the manufactured account outlived its transaction').toBe(0)
    } finally {
      await sql.end()
    }
  })

  it('org_find_user_by_email answers EXISTENCE only — no name, no address (decision 3)', async () => {
    // Superadmin-only since 20261016010000 (the org-admin refusal is asserted in
    // "org self-management").
    const superadmin = await signIn('owner@demo.local')
    const found = await superadmin.rpc('org_find_user_by_email', { check_org_id: pstOrgId, target_email: 'bob@demo.local' })
    expect(found.data?.[0]?.user_id, 'CONTROL: the row is real, so the absences below mean something').toBeTruthy()
    expect(Object.keys(found.data![0]!)).toEqual(['user_id'])
  })

  it('org_member_profiles still gives an ORG ADMIN the roster, and an ordinary member nothing', async () => {
    const asAdmin = await alice.rpc('org_member_profiles', { check_org_id: visualOrgId })
    expect(
      (asAdmin.data ?? []).some((r: { email: string | null }) => (r.email ?? '').includes('@')),
      'an org admin must still see the addresses of the people they administer',
    ).toBe(true)

    const charlie = await signIn('charlie@demo.local')
    expect((await charlie.rpc('org_member_profiles', { check_org_id: visualOrgId })).data ?? []).toEqual([])
  })

  it('sd_match_contacts tolerates a STRINGIFIED toggle instead of raising (review A, 2026-09-17)', async () => {
    // `sd_events.format` is an unconstrained jsonb blob. An earlier draft read
    // the flag as `(format -> 'shareContactOnMatch')::boolean`, which raises
    // 22023 on a JSON STRING and would abort the whole query for that event —
    // and the contact-share write is WRITE-ONCE AND NEVER RETRIED, so the
    // failure would have been permanent and silent for every pair.
    const sql = postgres(ownerDbUrl, { prepare: false, max: 1 })
    try {
      const body = (
        await sql`select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'sd_match_contacts'`
      )[0]!.prosrc as string
      expect(/->>\s*'shareContactOnMatch'/.test(body), 'the flag must be read with ->>').toBe(true)
      expect(
        /->\s*'shareContactOnMatch'\s*\)\s*::\s*boolean/.test(body),
        'the ::boolean cast is back — it raises 22023 on a stringified flag',
      ).toBe(false)

      // The behaviour itself, over all four real shapes.
      for (const [json, expected] of [
        [`'{"shareContactOnMatch": true}'`, true],
        [`'{"shareContactOnMatch": "true"}'`, true],
        [`'{}'`, false],
        [`'null'`, false],
      ] as const) {
        const r = await sql.unsafe(
          `select coalesce(f ->> 'shareContactOnMatch', '') = 'true' as v from (select ${json}::jsonb as f) t`,
        )
        expect(r[0]!.v, `format ${json} evaluated wrongly`).toBe(expected)
      }
    } finally {
      await sql.end()
    }
  })

  it('a superadmin may READ every private row but may not WRITE anyone else\'s (review A, 2026-09-17)', async () => {
    // An earlier draft carried `user_private_write_superadmin ... for all`,
    // whose UPDATE half let a superadmin overwrite ANY user's settings blob —
    // never intended, and its own comment described a different capability
    // (`is_superadmin` writes) that no api role has at all. docs/20 §8.1's
    // lesson: a `for all` policy's USING governs SELECT too, so split them.
    const charlie = await signIn('charlie@demo.local')
    const written = await owner
      .from('user_private')
      .update({ settings: { hijacked: true } })
      .eq('user_id', charlieUserId)
      .select()
    expect(written.data ?? [], 'a superadmin wrote another user\'s private row').toEqual([])

    // Asserted from the SUBJECT's side too — "no rows returned" alone could
    // mean the write landed and the read-back was filtered.
    const after = await charlie.rpc('current_user_private')
    expect(after.data?.[0]?.settings).toEqual({})

    // CONTROL 1: the superadmin CAN still read every row, so the block above is
    // specifically on writing.
    const read = await owner.from('user_private').select('user_id')
    expect((read.data ?? []).length, 'the superadmin lost their read of user_private').toBeGreaterThan(1)

    // CONTROL 2: and can still write their OWN, so the refusal is about the
    // ROW, not about the table being read-only.
    expect((await owner.rpc('set_current_user_settings', { new_settings: { probe: 1 } })).error).toBeNull()
    await owner.rpc('set_current_user_settings', { new_settings: {} })
  })

  it('no `for all` policy exists on user_private', async () => {
    const sql = postgres(ownerDbUrl, { prepare: false, max: 1 })
    try {
      const pols = await sql`select polname, polcmd from pg_policy
                             where polrelid = 'public.user_private'::regclass order by polname`
      expect(pols.length, 'user_private has no policies — this check is vacuous').toBeGreaterThan(0)
      for (const p of pols) {
        expect(p.polcmd, `user_private.${p.polname} is a for-all policy`).not.toBe('*')
      }
      // CONTROL: `polcmd = '*'` is a shape this query really can return, so the
      // loop above is not matching on something that never occurs.
      const anyForAll = await sql`select count(*)::int as n from pg_policy where polcmd = '*'`
      expect((anyForAll[0]!.n as number) > 0, 'no for-all policy exists anywhere — the check is vacuous').toBe(true)
    } finally {
      await sql.end()
    }
  })
})

// ---------------------------------------------------------------------------
// VIEW-AS MODE 1 SELF-MASKS (20260920010000) — the voluntary blindfold.
//
// WHY THIS BLOCK EXISTS AND WHAT IT IS ACTUALLY PROVING. The structural tests
// in the view-as block above assert the DECLARATION is shaped correctly. They
// cannot tell you the mask works: a computed column that silently returned
// true for every row would pass every one of them. So this block signs in as a
// real org admin whose RLS returns EVERYONE's rows, and proves the mask cuts it
// down to her own — through PostgREST, the same path the renderer uses.
//
// The non-vacuity control is the whole game here (docs/03's vacuity rule). "The
// admin sees 0 rows" is exactly what a broken mask that always returned false
// would also produce, and it would look like a working blindfold while
// silently hiding the participant's OWN data too. So the assertions are
// paired: the admin's masked count must DROP, and an ordinary participant's
// masked count must STAY, against the very same rows.
// ---------------------------------------------------------------------------
describe('view-as mode 1: the participant self-mask blinds an admin without blinding a participant', () => {
  const maskServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  let maskAdmin: SupabaseClient
  let maskCharlie: SupabaseClient
  let maskEventId = ''
  let maskAliceSeat = ''
  let maskCharlieSeat = ''
  let maskOrgId = ''

  beforeAll(async () => {
    if (!maskServiceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set — run `pnpm dev` once')
    maskAdmin = createClient(url, maskServiceKey, { auth: { persistSession: false } })
    maskCharlie = await signIn('charlie@demo.local')

    maskOrgId = (await maskAdmin.from('orgs').select('id').eq('slug', 'demo-dating').single()).data!.id as string
    // Resolved through the owner connection: since the email slice no api role
    // can map an address to a user id, which is the point of that slice.
    const aliceId = await userIdOf('alice@demo.local')
    const charlieId = await userIdOf('charlie@demo.local')

    // A dedicated event so this block never depends on, or disturbs, seed or
    // e2e state.
    const ev = await maskAdmin
      .from('sd_events')
      .insert({
        org_id: maskOrgId,
        name: 'RLS fixture — self-mask',
        state: 'open',
        scheduled_at: new Date().toISOString(),
      })
      .select('id')
      .single()
    if (ev.error) throw new Error(`fixture event failed: ${ev.error.message}`)
    maskEventId = ev.data!.id as string

    const seat = async (userId: string) => {
      const r = await maskAdmin
        .from('sd_participants')
        .insert({
          org_id: maskOrgId,
          event_id: maskEventId,
          user_id: userId,
          seat_type: 'participant',
          status: 'registered',
        })
        .select('id')
        .single()
      if (r.error) throw new Error(`fixture seat failed: ${r.error.message}`)
      return r.data!.id as string
    }
    // THE ADMIN IS GENUINELY REGISTERED. That is the founder's scenario: she is
    // not pretending to be a participant, she IS one — and her admin reach is
    // exactly what spoils it.
    maskAliceSeat = await seat(aliceId)
    maskCharlieSeat = await seat(charlieId)

    // One interest row each, in opposite directions, so neither party's row is
    // the other's and "mine" is a real distinction rather than a count.
    const ins = await maskAdmin.from('sd_interest').insert([
      {
        org_id: maskOrgId,
        event_id: maskEventId,
        rater_participant_id: maskAliceSeat,
        target_participant_id: maskCharlieSeat,
        verdict: 'interested',
      },
      {
        org_id: maskOrgId,
        event_id: maskEventId,
        rater_participant_id: maskCharlieSeat,
        target_participant_id: maskAliceSeat,
        verdict: 'interested',
      },
    ])
    if (ins.error) throw new Error(`fixture interest failed: ${ins.error.message}`)
  })

  afterAll(async () => {
    // sd_events cascades participants/interest; the scope node follows the event.
    if (maskEventId) {
      const node = await maskAdmin.from('sd_events').select('scope_node_id').eq('id', maskEventId).maybeSingle()
      await maskAdmin.from('sd_events').delete().eq('id', maskEventId)
      const nodeId = node.data?.scope_node_id as string | null | undefined
      if (nodeId) await maskAdmin.from('module_scope_nodes').delete().eq('id', nodeId)
    }
  })

  it('CONTROL: alice is an org ADMIN of demo-dating, so her RLS returns BOTH interest rows', async () => {
    // The premise of the whole feature. If this ever returns 1, the spoiler
    // problem was fixed elsewhere and the mask stopped being load-bearing.
    const seen = await alice.from('sd_interest').select('id').eq('event_id', maskEventId)
    expect(seen.error).toBeNull()
    expect(
      seen.data?.length,
      'an org admin no longer reads every interest row — the premise of the self-mask changed',
    ).toBe(2)
  })

  it('MASKED: the same admin sees only the row SHE rated — the blindfold', async () => {
    const masked = await alice
      .from('sd_interest')
      .select('id')
      .eq('event_id', maskEventId)
      .eq('sd_interest_mine', true)
    expect(masked.error, `the mask column is missing or unreadable: ${JSON.stringify(masked.error)}`).toBeNull()
    expect(masked.data?.length, 'the mask did not narrow an admin to her own interest rows').toBe(1)

    // ...and it kept HERS, not merely one of them.
    const row = await maskAdmin
      .from('sd_interest')
      .select('rater_participant_id')
      .eq('id', masked.data![0]!.id)
      .single()
    expect(row.data?.rater_participant_id, 'the mask kept the WRONG row').toBe(maskAliceSeat)
  })

  it('NON-VACUITY: an ordinary participant is NOT blinded by the same mask', async () => {
    // The control that separates "the mask works" from "the mask returns false
    // for everything". Charlie's RLS already limits him to his own row, and the
    // mask must leave it alone.
    const plain = await maskCharlie.from('sd_interest').select('id').eq('event_id', maskEventId)
    expect(plain.error).toBeNull()
    expect(plain.data?.length, 'charlie cannot read his own interest row — fixture broken').toBe(1)

    const masked = await maskCharlie
      .from('sd_interest')
      .select('id')
      .eq('event_id', maskEventId)
      .eq('sd_interest_mine', true)
    expect(masked.error).toBeNull()
    expect(
      masked.data?.length,
      'the mask hid a participant from their OWN row — it is returning false for everything',
    ).toBe(1)
  })

  it('the mask only ever SUBTRACTS: nobody learns who rated THEM through it', async () => {
    // A mask cannot add rows. Charlie may not see alice's interest in him
    // either before or after masking — the one-sided secret is RLS's job, and
    // this feature must not have widened it.
    const all = await maskCharlie
      .from('sd_interest')
      .select('id, rater_participant_id')
      .eq('event_id', maskEventId)
    expect(all.error).toBeNull()
    expect(
      (all.data ?? []).some((r) => r.rater_participant_id === maskAliceSeat),
      'a participant can see who rated THEM — the one-sided secret leaked',
    ).toBe(false)
  })

  it('DRIFT GUARD: each mask still calls the seat predicate its table policy uses', async () => {
    // The mask's whole justification is that it REUSES the module's own
    // definition of "mine" instead of restating it. If a policy is ever
    // rewritten to define ownership differently, the mask silently diverges and
    // the blindfold starts lying. This fails loudly instead.
    const sql = postgres(process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres', {
      prepare: false,
      max: 1,
    })
    try {
      const MASKS: [string, string, string][] = [
        ['sd_interest_mine', 'sd_interest', 'sd_interest_select'],
        ['sd_matches_mine', 'sd_matches', 'sd_matches_select'],
        ['sd_pairings_mine', 'sd_pairings', 'sd_pairings_select'],
      ]
      for (const [fn, table, policy] of MASKS) {
        const def = await sql<{ def: string }[]>`
          select pg_get_functiondef(p.oid) as def from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = ${fn}`
        expect(def.length, `${fn} does not exist — 20260920010000 is not applied`).toBe(1)
        expect(
          def[0]!.def.includes('sd_owns_participant'),
          `${fn} no longer calls sd_owns_participant — it stopped reusing the module's own seat predicate`,
        ).toBe(true)

        const pol = await sql<{ qual: string | null }[]>`
          select qual from pg_policies
          where schemaname = 'public' and tablename = ${table} and policyname = ${policy}`
        expect(pol.length, `${policy} is missing — the table this mask mirrors changed shape`).toBe(1)
        expect(
          (pol[0]!.qual ?? '').includes('sd_owns_participant'),
          `${policy} no longer uses sd_owns_participant but ${fn} still does — the mask has drifted ` +
            `from the policy it mirrors`,
        ).toBe(true)
      }
    } finally {
      await sql.end()
    }
  })
})

// ---------------------------------------------------------------------------
// RANK-MAPPING THE LAST THREE MODULES (20260925030000, docs/24).
//
// matchmaking, synagogue-schedules and visual-messaging had every role at rank
// 0 until 2026-09-25, because module_position_rank(module_key, role) carried no
// `case` arm for them and the generic fallback only recognises the literal
// words director/coordinator/lead/position, which no module ever grants.
//
// WHY THESE EXIST, over the parity test in the view-as block above. That test
// asserts TS `positions` == SQL module_position_rank(), which is the right
// check for DRIFT — but it passes if someone edits BOTH sides together, which
// is exactly what a deliberate re-rank looks like. These pin the NUMBERS as
// literals and, more importantly, pin the AUTHORITY CONSEQUENCES the founder
// decided, which no parity check can see.
//
// TEETH, MEASURED BY ACTUALLY REVERTING THE FUNCTION BODY AND RE-RUNNING —
// not predicted. Pre-migration: 3 of the 5 FAIL and 2 PASS.
//   1. the eight ranks .................. FAILS ("expected +0 to be 3")
//   2. CONTROL, already-mapped modules .. PASSES — it is a control; passing on
//      both sides is the point, and it failing would mean this migration had
//      moved a ladder it must not touch.
//   3. module_has_manager_grant ......... FAILS ("expected false to be true")
//   4. admin may manage below / not peer  FAILS its FIRST half. An earlier
//      draft of this comment called it a pure PIN that passes both sides. That
//      was WRONG and the revert caught it: pre-migration `admin` is rank 0, so
//      it cannot manage a `single` seat either. Only its SECOND half is a pin —
//      and note it passes pre-migration for a DIFFERENT REASON (0 > 0 is false)
//      than post-migration (3 > 3 is false, plus strictly_contains(null,null)).
//      Same verdict, different mechanism, which is exactly the kind of thing a
//      predicted-not-measured label hides.
//   5. rank-1 holder gains no write ..... PASSES both sides. A genuine PIN: it
//      guards a bound this migration must not have widened.
// ---------------------------------------------------------------------------
describe('rank-mapping the last three modules (20260925030000)', () => {
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''

  async function orgIdBySlug(slug: string): Promise<string> {
    const svc = createClient(url, svcKey, { auth: { persistSession: false } })
    const { data, error } = await svc.from('orgs').select('id').eq('slug', slug).single()
    expect(error, `resolving org ${slug}: ${JSON.stringify(error)}`).toBeNull()
    return data!.id as string
  }

  it('the eight newly-mapped (module, role) ranks are exactly what was decided', async () => {
    const alice = await signIn('alice@demo.local')
    const expected: [string, string, number][] = [
      // matchmaking — admin is Coordinator tier; matchmaker is an ASSIGNEE,
      // deliberately BELOW the rank-2 manager threshold (founder, docs/24 4.2).
      ['matchmaking', 'admin', 3],
      ['matchmaking', 'matchmaker', 1],
      ['matchmaking', 'single', 0],
      // synagogue-schedules — a maker may NOT mint another maker (founder, 4.3).
      ['synagogue-schedules', 'maker', 1],
      ['synagogue-schedules', 'viewer', 0],
      // visual-messaging — moderator authority is vm_can_moderate_org()'s
      // role-NAME check, which never reads rank, so rank 1 hands it no
      // grants-administration it never needed.
      ['visual-messaging', 'admin', 3],
      ['visual-messaging', 'moderator', 1],
      ['visual-messaging', 'member', 0],
    ]
    for (const [moduleKey, role, rank] of expected) {
      const { data, error } = await alice.rpc('module_position_rank', { module_key: moduleKey, role })
      expect(error, `${moduleKey}/${role}: ${JSON.stringify(error)}`).toBeNull()
      expect(data, `${moduleKey}/${role}`).toBe(rank)
    }
  })

  it('CONTROL: the three already-mapped modules are untouched by this migration', async () => {
    const alice = await signIn('alice@demo.local')
    const unchanged: [string, string, number][] = [
      ['classroom', 'professor', 2],
      ['classroom', 'ga', 1],
      ['classroom', 'student', 1],
      ['nail-salon', 'admin', 3],
      ['nail-salon', 'manager', 2],
      ['nail-salon', 'worker', 1],
      ['nail-salon', 'customer', 0],
      ['speed-dating', 'organizer', 2],
      ['speed-dating', 'host', 1],
      ['speed-dating', 'participant', 0],
      // and the generic fallback still answers for the unmapped vocabularies
      ['sample', 'lead', 2],
      ['sample', 'director', 4],
      ['stub', 'admin', 0],
    ]
    for (const [moduleKey, role, rank] of unchanged) {
      const { data } = await alice.rpc('module_position_rank', { module_key: moduleKey, role })
      expect(data, `${moduleKey}/${role} moved — this migration must not touch it`).toBe(rank)
    }
  })

  it('module_has_manager_grant: the two admins now cross rank 2, and NOBODY else does', async () => {
    // THE UNBLOCK. This predicate gates module_roles_{insert,update,delete}_
    // module_manager, which were DEAD POLICIES for these modules while every
    // role sat at rank 0 — the reason docs/19's census leak could not be closed
    // (no replacement read path existed for the people who legitimately
    // administer grants). It does NOT consult is_org_admin, so Alice being an
    // org owner does not contaminate the result: it measures her module grant.
    const alice = await signIn('alice@demo.local')
    const mel = await signIn('mel@demo.local')
    const charlie = await signIn('charlie@demo.local')

    const match = await orgIdBySlug('demo-match')
    const shul = await orgIdBySlug('demo-shul')
    const visual = await orgIdBySlug('demo-visual')

    // TRUE — the widening, and the whole point of the migration.
    for (const [client, org, moduleKey, who] of [
      [alice, match, 'matchmaking', 'alice/matchmaking-admin'],
      [alice, visual, 'visual-messaging', 'alice/vm-admin'],
    ] as const) {
      const { data, error } = await client.rpc('module_has_manager_grant', {
        check_org_id: org,
        check_module_key: moduleKey,
      })
      expect(error, `${who}: ${JSON.stringify(error)}`).toBeNull()
      expect(data, `${who} should now hold a manager grant`).toBe(true)
    }

    // FALSE — the founder's two rank decisions, asserted exactly where they bite.
    for (const [client, org, moduleKey, who] of [
      [alice, shul, 'synagogue-schedules', 'alice/synagogue-maker (rank 1)'],
      [mel, match, 'matchmaking', 'mel/matchmaker (rank 1)'],
      [charlie, match, 'matchmaking', 'charlie/single (rank 0)'],
      [charlie, visual, 'visual-messaging', 'charlie/vm-member (rank 0)'],
    ] as const) {
      const { data, error } = await client.rpc('module_has_manager_grant', {
        check_org_id: org,
        check_module_key: moduleKey,
      })
      expect(error, `${who}: ${JSON.stringify(error)}`).toBeNull()
      expect(data, `${who} must NOT hold a manager grant`).toBe(false)
    }
  })

  it('an admin (3) may manage seats below, but may NOT mint another admin (teeth + pin)', async () => {
    // The bound on the widening, and it is not luck. rank(3) > rank(3) is
    // false, and the same-role escape branch additionally requires
    // module_scope_strictly_contains(caller_scope, seat_scope), which is FALSE
    // for (null, null). All three of these modules are single-global-entity
    // with zero module_scope_nodes rows, so every grant is global and that
    // branch can never fire. Minting a second module admin therefore stays an
    // ORG-ADMIN act, exactly as it already is in nail-salon and speed-dating.
    const alice = await signIn('alice@demo.local')
    const match = await orgIdBySlug('demo-match')

    const below = await alice.rpc('module_caller_can_manage_seat', {
      check_org_id: match,
      check_module_key: 'matchmaking',
      seat_role: 'single',
      seat_scope: null,
    })
    expect(below.error, JSON.stringify(below.error)).toBeNull()
    expect(below.data, 'admin(3) should be able to manage a single(0) seat').toBe(true)

    const peer = await alice.rpc('module_caller_can_manage_seat', {
      check_org_id: match,
      check_module_key: 'matchmaking',
      seat_role: 'admin',
      seat_scope: null,
    })
    expect(peer.error, JSON.stringify(peer.error)).toBeNull()
    expect(peer.data, 'admin(3) must NOT be able to mint another admin(3)').toBe(false)
  })

  it('PIN: a rank-1 holder gains no write power — no module_roles policy admits them', async () => {
    // The reason matchmaker/maker/moderator at rank 1 is safe. Every
    // module_roles write policy requires module_has_manager_grant (>= 2),
    // is_org_admin, or is_superadmin. So module_caller_can_manage_seat being
    // permissive at rank 1 (1 > 0 holds for a `single` seat) is UNREACHABLE:
    // the trigger that calls it is never reached, because no policy lets the
    // statement in at all. This turns that reasoning into a measured fact, and
    // it would fail loudly if a future policy were ever keyed directly on
    // module_caller_can_manage_seat without a rank floor.
    const mel = await signIn('mel@demo.local')
    const charlieClient = await signIn('charlie@demo.local')
    const charlieId = (await charlieClient.auth.getUser()).data.user!.id
    const match = await orgIdBySlug('demo-match')
    const svc = createClient(url, svcKey, { auth: { persistSession: false } })

    const attempt = await mel.from('module_roles').insert({
      org_id: match,
      user_id: charlieId,
      module_key: 'matchmaking',
      role: 'single',
      scope_ref: null,
    })
    try {
      expect(attempt.error, 'a matchmaker (rank 1) must not be able to mint any grant').not.toBeNull()
    } finally {
      // Defensive: if that assertion ever fails, the row is real and e2e runs
      // next in CI on this same database with no reset. Never leave it behind.
      if (attempt.error === null) {
        await svc
          .from('module_roles')
          .delete()
          .eq('org_id', match)
          .eq('user_id', charlieId)
          .eq('module_key', 'matchmaking')
          .eq('role', 'single')
      }
    }

    // NON-VACUITY CONTROL (docs/03): the same shape of insert, by someone who
    // IS entitled, really does succeed — so Mel's refusal is about her rank,
    // not a malformed row, the wrong org, or a unique-constraint clash.
    const alice = await signIn('alice@demo.local')
    const control = await alice.from('module_roles').insert({
      org_id: match,
      user_id: charlieId,
      module_key: 'matchmaking',
      role: 'matchmaker',
      scope_ref: null,
    })
    try {
      expect(control.error, `control insert should succeed: ${JSON.stringify(control.error)}`).toBeNull()
    } finally {
      const cleanup = await svc
        .from('module_roles')
        .delete()
        .eq('org_id', match)
        .eq('user_id', charlieId)
        .eq('module_key', 'matchmaking')
        .eq('role', 'matchmaker')
      expect(cleanup.error, `control cleanup failed — CI-order hazard: ${JSON.stringify(cleanup.error)}`).toBeNull()
    }
  })

  it('none of the SEVEN newly rank-differential pairs can open a view-as session', async () => {
    // EARNED BY ADVERSARIAL REVIEW, 2026-09-25. The migration header originally
    // listed four rank consumers and missed this one: view_as_guard_session is
    // GENERIC (its module_key comes from the inserted row), it is bound and
    // enabled, and view_as_sessions_insert_actor's WITH CHECK is only
    // "actor_user_id = auth.uid() AND is_org_member(org_id)" — so ANY org member
    // may attempt an insert and this trigger is the whole authority gate.
    //
    // Rank-mapping flipped that trigger's RANK arm from false to true for all
    // seven of these pairs. They are still refused, by the EDGE arm alone. So
    // where they used to be blocked by two independent conjuncts, they are now
    // blocked by one — and that one denies through coalesce(..., false), i.e.
    // the ABSENCE of a case arm rather than an explicit rule. That is a correct
    // and intended consequence of having ranks at all, but it means a future
    // edit to module_view_as_edge() is now sufficient on its own to open a
    // session here. This test is the tripwire for that.
    const alice = await signIn('alice@demo.local')
    const aliceId = (await alice.auth.getUser()).data.user!.id
    const match = await orgIdBySlug('demo-match')
    const shul = await orgIdBySlug('demo-shul')
    const visual = await orgIdBySlug('demo-visual')

    const svc = createClient(url, svcKey, { auth: { persistSession: false } })
    const someoneElse = async (org: string, moduleKey: string, role: string) => {
      const { data } = await svc
        .from('module_roles')
        .select('user_id')
        .eq('org_id', org)
        .eq('module_key', moduleKey)
        .eq('role', role)
        .limit(1)
      return (data?.[0]?.user_id as string | undefined) ?? aliceId
    }

    const pairs: [string, string, string, string][] = [
      [match, 'matchmaking', 'admin', 'matchmaker'],
      [match, 'matchmaking', 'admin', 'single'],
      [match, 'matchmaking', 'matchmaker', 'single'],
      [shul, 'synagogue-schedules', 'maker', 'viewer'],
      [visual, 'visual-messaging', 'admin', 'moderator'],
      [visual, 'visual-messaging', 'admin', 'member'],
      [visual, 'visual-messaging', 'moderator', 'member'],
    ]

    for (const [org, moduleKey, , targetRole] of pairs) {
      const target = await someoneElse(org, moduleKey, targetRole)
      const { error } = await alice.from('view_as_sessions').insert({
        org_id: org,
        module_key: moduleKey,
        actor_user_id: aliceId,
        target_user_id: target,
        target_role: targetRole,
        target_scope_ref: null,
      })
      expect(error, `${moduleKey} -> ${targetRole} must NOT open a session`).not.toBeNull()
    }

    // NON-VACUITY CONTROL (docs/03). Every refusal above must be the GUARD
    // refusing, not the table rejecting the row shape, the org being wrong, or
    // a NOT NULL violation. The SQL edge mirror is the thing doing the denying,
    // so assert it can say YES — for a pair that is genuinely declared ON.
    for (const [moduleKey, from, to, expected] of [
      ['classroom', 'professor', 'ga', true],
      ['nail-salon', 'admin', 'worker', true],
      ['matchmaking', 'admin', 'single', false],
    ] as const) {
      const { data } = await alice.rpc('module_view_as_edge', {
        module_key: moduleKey,
        from_role: from,
        to_role: to,
      })
      expect(data, `module_view_as_edge(${moduleKey}, ${from}, ${to})`).toBe(expected)
    }
  })
})

// ---------------------------------------------------------------------------
// THE MODULE-ROLE CENSUS LEAK, CLOSED (20261002010000)
//
// Before this migration `module_roles_select_member` was
// `is_org_member(org_id) OR is_superadmin()` — no module, role or self filter —
// so any active member of an org read every grant in it. In `demo-match` that
// is the membership of the dating pool (docs/19 "ADJACENT, FOUND 2026-09-10",
// docs/24 §5.5, docs/20 §8.4).
//
// WHAT THESE TESTS ASSERT IS THE EFFECTIVE READ SET, NEVER ONE POLICY. Three
// permissive policies admit a reader here — the new SELECT policy and the two
// surviving `for all` write policies, whose USING governs SELECT as well
// (docs/20 §8.1). Asserting the new policy's text alone would reproduce that
// exact trap, so every test below signs in as a real user and counts rows.
//
// EACH ARM IS ISOLATED, because the demo fixtures confound them: alice is BOTH
// an org owner and a rank-3 matchmaking admin, so her full read proves nothing
// about which arm supplied it. The subjects below are chosen so that exactly
// one arm can be responsible.
// ---------------------------------------------------------------------------
describe('the module-role census leak is closed (20261002010000)', () => {
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const svc = () => createClient(url, svcKey, { auth: { persistSession: false } })

  // CRITICAL, AND IT BROKE e2e BEFORE THIS EXISTED — the same trap documented at
  // the salon view-as block above, hit again here for the same reason. One test
  // below signs in as grace, because she is the ONLY plain-org-member holder of a
  // SCOPED rank-2 grant on the platform and therefore the only subject that can
  // isolate the module_has_manager_grant arm. That real password sign-in advances
  // her last_sign_in_at, which phase 1's capture trigger records into
  // login_events/login_rollup — and apps/web/e2e/platform.spec.ts:2182 asserts
  // grace has NEVER signed in, to prove "absent rollup row reads as absence, not
  // error". CI runs this suite immediately before e2e on the SAME database with no
  // reset between, and THIS describe is the last in the file, so its pollution is
  // the pollution e2e sees. Measured: without this cleanup that e2e test fails
  // deterministically (1 login_rollup row for grace after the suite).
  // Both tables are read-only to every api role INCLUDING the superadmin, so the
  // delete cannot go through an RLS client — it needs the raw owner connection.
  afterAll(async () => {
    const graceId = await userIdOf('grace@demo.local')
    const sql = postgres(ownerDbUrl, { prepare: false, max: 1 })
    try {
      await sql`delete from public.login_events where user_id = ${graceId}`
      await sql`delete from public.login_rollup where user_id = ${graceId}`
    } finally {
      await sql.end()
    }
  })

  async function orgIdBySlug(slug: string): Promise<string> {
    const { data, error } = await svc().from('orgs').select('id').eq('slug', slug).single()
    expect(error, `resolving org ${slug}: ${JSON.stringify(error)}`).toBeNull()
    return data!.id as string
  }

  /** What the table REALLY holds, read past RLS. The control for every "0". */
  async function actualGrants(orgId: string) {
    const { data, error } = await svc()
      .from('module_roles')
      .select('user_id, module_key, role')
      .eq('org_id', orgId)
    expect(error, `service-role read of ${orgId}: ${JSON.stringify(error)}`).toBeNull()
    return (data ?? []) as { user_id: string; module_key: string; role: string }[]
  }

  it('an ordinary member no longer reads the census — only their own grants', async () => {
    const match = await orgIdBySlug('demo-match')
    const dana = await signIn('dana@demo.local')
    const danaId = (await dana.auth.getUser()).data.user!.id

    const { data, error } = await dana.from('module_roles').select('user_id, role').eq('org_id', match)
    expect(error, `dana reading module_roles: ${JSON.stringify(error)}`).toBeNull()
    const rows = data ?? []

    // NON-VACUITY, FIRST DIRECTION: she really does read something, so a later
    // "0 others" is not just a broken query or a denied table.
    expect(rows.length, 'dana must still read her OWN grant').toBeGreaterThan(0)
    expect(rows.every((r) => r.user_id === danaId), 'dana must read nobody else').toBe(true)

    // NON-VACUITY, SECOND DIRECTION — the one that actually matters. The zero
    // must be an EXCLUSION, not an empty table: demo-match genuinely holds
    // other people's grants, and specifically other people holding `single`,
    // which is the dating-pool census this migration exists to close.
    const real = await actualGrants(match)
    const othersSingle = real.filter((r) => r.user_id !== danaId && r.role === 'single')
    expect(othersSingle.length, 'CONTROL: demo-match must hold other members’ `single` grants').toBeGreaterThan(0)
    expect(real.length, 'CONTROL: dana must be reading fewer rows than exist').toBeGreaterThan(rows.length)
  })

  it('a matchmaker (rank 1) gets no broader read than any other member — docs/24 §5.5, intended', async () => {
    // Recorded as a TEST and not only in prose because it looks like a
    // regression: the person whose job is matchmaking cannot enumerate the
    // pool through this table. The founder-decided rank for `matchmaker` is 1
    // (an assignee, not a manager), and her legitimate reach is
    // mm_matchmaker_assignments, not module_roles.
    const match = await orgIdBySlug('demo-match')
    const mel = await signIn('mel@demo.local')
    const melId = (await mel.auth.getUser()).data.user!.id
    const { data } = await mel.from('module_roles').select('user_id, role').eq('org_id', match)
    const rows = data ?? []
    expect(rows.length, 'mel must still read her own matchmaker grant').toBeGreaterThan(0)
    expect(rows.every((r) => r.user_id === melId), 'a rank-1 matchmaker reads nobody else').toBe(true)

    // CONTROL: her rank really is 1, so this is the rank rule and not an
    // accident of her having no grant to be found by.
    const { data: rank } = await mel.rpc('module_position_rank', { module_key: 'matchmaking', role: 'matchmaker' })
    expect(rank, 'CONTROL: matchmaker is rank 1').toBe(1)
  })

  it('A RANK-2 MANAGER WHO IS NOT AN ORG ADMIN still reads that module’s whole roster — including a SCOPED grant', async () => {
    // grace is the sharpest subject on the platform for this: she is only an
    // org MEMBER of demo-salon (never owner/admin, never superadmin) and her
    // nail-salon `manager` grant is SCOPED to one location. So a full read can
    // only have come from module_has_manager_grant — and it proves that
    // predicate does NOT carry has_module_role's `scope_ref is null` cliff,
    // which is the regression both adversarial reviewers caught in docs/19.
    const salon = await orgIdBySlug('demo-salon')
    const grace = await signIn('grace@demo.local')
    const graceId = (await grace.auth.getUser()).data.user!.id

    const { data: seat } = await svc()
      .from('org_members')
      .select('role, status')
      .eq('org_id', salon)
      .eq('user_id', graceId)
      .single()
    expect(seat?.role, 'CONTROL: grace must be a plain member, or this proves nothing').toBe('member')
    expect(seat?.status).toBe('active')

    const { data: own } = await svc()
      .from('module_roles')
      .select('role, scope_ref')
      .eq('org_id', salon)
      .eq('user_id', graceId)
    expect(own?.length, 'CONTROL: grace holds exactly one nail-salon grant').toBe(1)
    expect(own![0]!.role).toBe('manager')
    expect(own![0]!.scope_ref, 'CONTROL: and it is SCOPED, not global').not.toBeNull()

    const { data } = await grace.from('module_roles').select('user_id, role').eq('org_id', salon)
    const rows = data ?? []
    const real = await actualGrants(salon)
    expect(rows.length, 'a scoped rank-2 manager reads the module’s whole roster').toBe(real.length)
    expect(rows.some((r) => r.user_id !== graceId), 'and that includes other people').toBe(true)
  })

  it('AN ORG ADMIN WHO HOLDS NO MANAGER GRANT keeps the table — the arm module_has_manager_grant cannot supply', async () => {
    // docs/24 §1.6: org admins hold module authority WITHOUT ever holding a
    // module_roles row, and module_has_manager_grant does not consult
    // is_org_admin. Dropping that arm would strip them of the table silently.
    // Demonstrated as a BEFORE/AFTER on one person so nothing else can explain
    // it: orgtest holds only a rank-0 `stub`/`user` grant.
    const pst = await orgIdBySlug('platform-self-test')
    const orgtestId = await userIdOf('orgtest@demo.local')
    const client = await signIn('orgtest@demo.local')

    const { data: rank } = await client.rpc('module_position_rank', { module_key: 'stub', role: 'user' })
    expect(rank, 'CONTROL: orgtest’s only grant is rank 0').toBe(0)

    const before = (await client.from('module_roles').select('user_id').eq('org_id', pst)).data ?? []
    expect(before.every((r) => r.user_id === orgtestId), 'as a plain member he reads only himself').toBe(true)

    const real = await actualGrants(pst)
    expect(real.some((r) => r.user_id !== orgtestId), 'CONTROL: the org holds someone else’s grant').toBe(true)

    try {
      const promote = await alice
        .from('org_members')
        .update({ role: 'admin' })
        .eq('org_id', pst)
        .eq('user_id', orgtestId)
      expect(promote.error, `promoting orgtest: ${JSON.stringify(promote.error)}`).toBeNull()

      const after = (await client.from('module_roles').select('user_id').eq('org_id', pst)).data ?? []
      expect(after.length, 'an org admin reads the whole org’s grants').toBe(real.length)
      expect(after.some((r) => r.user_id !== orgtestId), 'including rows that are not his').toBe(true)
    } finally {
      // CI runs e2e next on this same database with no reset. Never leave him promoted.
      const restore = await alice
        .from('org_members')
        .update({ role: 'member' })
        .eq('org_id', pst)
        .eq('user_id', orgtestId)
      expect(restore.error, `restoring orgtest to member: ${JSON.stringify(restore.error)}`).toBeNull()
    }
  })

  it('a manager’s read stops at the MODULE boundary — rank 2 in one module is nothing in another', async () => {
    // module_has_manager_grant takes the ROW's module_key, so the arm is
    // evaluated per row. Proven on one person in one org holding rank 2 in
    // exactly one of the two modules that org uses.
    const demoA = await orgIdBySlug('demo-a')
    const bobId = await userIdOf('bob@demo.local')
    const real = await actualGrants(demoA)
    const classroomRows = real.filter((r) => r.module_key === 'classroom')
    const otherRows = real.filter((r) => r.module_key !== 'classroom')
    expect(classroomRows.length, 'CONTROL: demo-a holds classroom grants').toBeGreaterThan(0)
    expect(otherRows.length, 'CONTROL: demo-a also holds grants in a DIFFERENT module').toBeGreaterThan(0)

    try {
      expect(
        (await alice.from('org_members').insert({ org_id: demoA, user_id: bobId, role: 'member' })).error,
      ).toBeNull()
      await acceptInviteAs('bob@demo.local', demoA)
      expect(
        (
          await alice
            .from('module_roles')
            .insert({ org_id: demoA, user_id: bobId, module_key: 'classroom', role: 'professor' })
        ).error,
      ).toBeNull()

      const { data: rank } = await bob.rpc('module_position_rank', { module_key: 'classroom', role: 'professor' })
      expect(rank, 'CONTROL: professor is rank 2').toBe(2)

      const seen = (await bob.from('module_roles').select('user_id, module_key').eq('org_id', demoA)).data ?? []
      const seenClassroom = seen.filter((r) => r.module_key === 'classroom')
      const seenOther = seen.filter((r) => r.module_key !== 'classroom')
      // +1: his own professor grant, created above.
      expect(seenClassroom.length, 'he reads every classroom grant').toBe(classroomRows.length + 1)
      expect(seenOther.length, 'and NONE of the other module’s').toBe(0)
    } finally {
      const s = svc()
      await s.from('module_roles').delete().eq('org_id', demoA).eq('user_id', bobId)
      await s.from('org_members').delete().eq('org_id', demoA).eq('user_id', bobId)
    }
  })

  it('the superadmin arm is load-bearing: the Owner Console reads an org it is not a member of', async () => {
    const match = await orgIdBySlug('demo-match')
    const owner = await signIn('owner@demo.local')
    const ownerId = (await owner.auth.getUser()).data.user!.id

    const { data: seat } = await svc()
      .from('org_members')
      .select('user_id')
      .eq('org_id', match)
      .eq('user_id', ownerId)
      .maybeSingle()
    expect(seat, 'CONTROL: the superadmin must NOT be a member, or this proves nothing').toBeNull()

    const real = await actualGrants(match)
    const { data } = await owner.from('module_roles').select('user_id').eq('org_id', match)
    expect((data ?? []).length, 'the superadmin reads every grant in the org').toBe(real.length)
    expect((data ?? []).every((r) => r.user_id !== ownerId), 'and holds none of them himself').toBe(true)
  })

  it('EVERY mode-2 view-as edge starts at a position SQL ranks >= 2 — the narrowed policy cannot break the target picker', async () => {
    // THE INVARIANT THIS MIGRATION NOW DEPENDS ON, AND THE CORRECTION THAT
    // UNBLOCKED IT. docs/24 §6 and docs/19's ADJACENT section both say the fix
    // breaks the view-as target picker for "a rank-1 caller with a live mode-1
    // edge", naming speed-dating's host -> participant. MEASURED, that is not
    // how the picker was reached (the in-module table page, retired 2026-11-26) — it called
    // targetsFor() only when `active.mode2` is true, and viewAsTabsFor() sets a
    // tab's mode2 only from an edge whose mode2 is true. A mode-1-only edge
    // never enumerates anybody — mode 1 renders the CALLER's own rows and needs
    // no person picker at all. host -> participant is mode1:true, mode2:false.
    //
    // So the picker is safe exactly as long as every mode-2 edge starts at a
    // position of rank >= 2, which module_has_manager_grant admits. That is not
    // a law of the ladder, it is a property of today's declarations — so it is
    // asserted here, against SQL's rank (the authority the policy actually
    // calls), not the TypeScript mirror.
    const offenders: string[] = []
    let mode2Edges = 0
    for (const mod of moduleRegistry) {
      const decl = getModule(mod.key)?.viewAs
      if (!decl) continue
      for (const [from, targets] of Object.entries(decl.edges ?? {})) {
        for (const [to, edge] of Object.entries(targets as Record<string, { mode2?: boolean }>)) {
          if (!edge?.mode2) continue
          mode2Edges += 1
          const { data: rank, error } = await alice.rpc('module_position_rank', { module_key: mod.key, role: from })
          expect(error, `rank(${mod.key}, ${from}): ${JSON.stringify(error)}`).toBeNull()
          if ((rank as number) < 2) offenders.push(`${mod.key}: ${from} (rank ${rank}) -> ${to}`)
        }
      }
    }
    // NON-VACUITY: there must BE mode-2 edges, or this passes by having nothing
    // to check — the exact shape docs/03's vacuity section warns about.
    expect(mode2Edges, 'CONTROL: the platform must declare at least one mode-2 edge').toBeGreaterThan(0)
    expect(
      offenders,
      'A mode-2 edge from a rank-<2 position would make the view-as target picker read ' +
        'module_roles rows that 20261002010000 no longer returns, giving an empty picker ' +
        'instead of an error. Give that position rank >= 2, or give the picker a definer read path.',
    ).toEqual([])
  })

  it('CONTROL: the old blanket policy is gone and exactly one SELECT policy remains', async () => {
    const sql = postgres(ownerDbUrl, { prepare: false, max: 1 })
    try {
      const rows = await sql<{ polname: string; polcmd: string }[]>`
        select polname, polcmd::text from pg_policy where polrelid = 'public.module_roles'::regclass
      `
      const names = rows.map((r) => r.polname)
      expect(names, 'the blanket member-read policy must be gone').not.toContain('module_roles_select_member')
      expect(names).toContain('module_roles_select_self_or_manager')
      expect(rows.filter((r) => r.polcmd === 'r').length, 'exactly one SELECT-only policy').toBe(1)
      // CONTROL: the two `for all` policies survive, so the tests above are
      // measuring the real union and not a table that lost its other doors.
      expect(
        rows
          .filter((r) => r.polcmd === '*')
          .map((r) => r.polname)
          .sort(),
        // module_roles_staff_area (20261127010000) is RESTRICTIVE: it narrows a
        // staff "View as" to the area and widens nothing (view-as-staff.test.ts).
      ).toEqual(['module_roles_staff_area', 'module_roles_write_org_admin', 'module_roles_write_superadmin'])
    } finally {
      await sql.end()
    }
  })
})

describe('mm_assignment_covers_me takes no matchmaker argument (20261007010000)', () => {
  // docs/24 §6b.1 item 3: the function used to take check_matchmaker_id and
  // never read it, so mm_assignments_select's arm READ as a matchmaker check
  // and was really "any assignment that targets me". This migration drops the
  // argument and changes nothing else — so the tests are (1) the signature no
  // longer lies, and (2) behaviour is exactly what it was, both directions.
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const svc = () => createClient(url, svcKey, { auth: { persistSession: false } })

  it('exactly one overload, two arguments, none of them a matchmaker', async () => {
    const sql = postgres(ownerDbUrl, { prepare: false, max: 1 })
    try {
      const rows = await sql<{ args: string[] | null }[]>`
        select p.proargnames::text[] as args
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'mm_assignment_covers_me'
      `
      expect(rows.length, 'mm_assignment_covers_me must exist exactly once (the 3-arg overload must be gone)').toBe(1)
      expect(rows[0]!.args).toEqual(['check_target_group_id', 'check_target_user_id'])

      const pol = await sql<{ qual: string }[]>`
        select pg_get_expr(polqual, polrelid) as qual from pg_policy
        where polrelid = 'public.mm_matchmaker_assignments'::regclass and polname = 'mm_assignments_select'
      `
      expect(pol.length, 'CONTROL: mm_assignments_select exists').toBe(1)
      expect(pol[0]!.qual).toContain('mm_assignment_covers_me(target_group_id, target_user_id)')
    } finally {
      await sql.end()
    }
  })

  it('the targeted single still reads their own assignment; another single does not', async () => {
    const charlieId = await userIdOf('charlie@demo.local')
    const { data: real, error: realErr } = await svc()
      .from('mm_matchmaker_assignments')
      .select('id, matchmaker_id')
      .eq('target_user_id', charlieId)
    expect(realErr).toBeNull()
    // CONTROL: the row exists, so dana's "0" below is an exclusion, not an empty table.
    expect(real?.length, 'CONTROL: the seeded mel->charlie assignment must exist').toBeGreaterThan(0)
    const ids = real!.map((r) => r.id as string)

    const charlie = await signIn('charlie@demo.local')
    const mine = await charlie.from('mm_matchmaker_assignments').select('id').in('id', ids)
    expect(mine.error).toBeNull()
    expect(mine.data?.length, 'charlie lost sight of who is assigned to him').toBe(ids.length)
    const yes = await charlie.rpc('mm_assignment_covers_me', { check_target_group_id: null, check_target_user_id: charlieId })
    expect(yes.error, JSON.stringify(yes.error)).toBeNull()
    expect(yes.data).toBe(true)

    const dana = await signIn('dana@demo.local')
    const theirs = await dana.from('mm_matchmaker_assignments').select('id').in('id', ids)
    expect(theirs.error).toBeNull()
    expect(theirs.data, 'dana read an assignment that targets charlie').toEqual([])
    const no = await dana.rpc('mm_assignment_covers_me', { check_target_group_id: null, check_target_user_id: charlieId })
    expect(no.error, JSON.stringify(no.error)).toBeNull()
    expect(no.data).toBe(false)
  })

  it('the old three-argument call no longer resolves', async () => {
    const charlie = await signIn('charlie@demo.local')
    const charlieId = await userIdOf('charlie@demo.local')
    const r = await charlie.rpc('mm_assignment_covers_me', {
      check_matchmaker_id: charlieId,
      check_target_group_id: null,
      check_target_user_id: charlieId,
    })
    // PostgREST answers "no function with these argument names" rather than
    // ignoring the extra key — so a caller still passing the lying argument
    // fails loudly instead of silently working.
    expect(r.error, 'a 3-argument call still resolved').not.toBeNull()
    // PGRST202 = "no function matches these arguments" — so this is the
    // signature refusing, not a sign-in or permission failure.
    expect(r.error?.code, JSON.stringify(r.error)).toBe('PGRST202')
  })
})

describe('visual messaging: the per-conversation seat is conversation_moderator (20261007020000)', () => {
  // docs/24 §4 item 4: `moderator` meant both an org-wide module role and a
  // seat in one conversation. The SEAT is renamed; the module role is not.
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const svc = () => createClient(url, svcKey, { auth: { persistSession: false } })
  const convIds: string[] = []
  let org = ''
  let charlieId = ''
  let danaId = ''

  beforeAll(async () => {
    org = (await svc().from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    charlieId = await userIdOf('charlie@demo.local')
    danaId = await userIdOf('dana@demo.local')
  })
  afterAll(async () => {
    for (const id of convIds) await svc().from('vm_conversations').delete().eq('id', id)
  })

  const makeConv = async (title: string) => {
    const c = await svc().from('vm_conversations').insert({ org_id: org, title, created_by: danaId }).select('id').single()
    if (c.error) throw new Error(`fixture conversation failed: ${c.error.message}`)
    convIds.push(c.data!.id as string)
    return c.data!.id as string
  }

  it('the old seat word is refused and the new one accepted', async () => {
    const conv = await makeConv('RLS fixture — seat word')
    const old = await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'moderator', status: 'active' })
    expect(old.error?.code, `'moderator' seat was accepted: ${JSON.stringify(old.error)}`).toBe('23514')
    const neu = await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'conversation_moderator', status: 'active' })
    expect(neu.error, JSON.stringify(neu.error)).toBeNull()
  })

  it('a conversation_moderator seat can post and moderate; a viewer seat in the same conversation cannot', async () => {
    const conv = await makeConv('RLS fixture — seat powers')
    const seats = await svc().from('vm_conversation_members').insert([
      { org_id: org, conversation_id: conv, user_id: charlieId, role: 'conversation_moderator', status: 'active' },
      { org_id: org, conversation_id: conv, user_id: danaId, role: 'viewer', status: 'active' },
    ])
    expect(seats.error, JSON.stringify(seats.error)).toBeNull()

    // CONTROL for "the power comes from the SEAT": charlie holds no org-wide
    // moderation (plain member, module role `member`), so vm_can_moderate_org
    // is false for him and only the seat arm can make vm_can_moderate true.
    // CONTROL for the viewer negative: dana is an ACTIVE org member, so her
    // "false" below is the seat word speaking, not a dead membership.
    const danaSeat = await svc().from('org_members').select('status').eq('org_id', org).eq('user_id', danaId).single()
    expect(danaSeat.data?.status, 'CONTROL: dana is not an active demo-visual member').toBe('active')

    const charlie = await signIn('charlie@demo.local')
    const orgTier = await charlie.rpc('vm_can_moderate_org', { check_org_id: org })
    expect(orgTier.error, JSON.stringify(orgTier.error)).toBeNull()
    expect(orgTier.data, 'CONTROL: charlie has org-wide moderation, so this test proves nothing about the seat').toBe(false)

    const mod = await charlie.rpc('vm_can_moderate', { check_conversation_id: conv })
    expect(mod.error, JSON.stringify(mod.error)).toBeNull()
    expect(mod.data, 'a conversation_moderator seat cannot moderate its conversation').toBe(true)
    const post = await charlie.rpc('vm_can_post', { check_conversation_id: conv })
    expect(post.error, JSON.stringify(post.error)).toBeNull()
    expect(post.data, 'a conversation_moderator seat cannot post').toBe(true)

    const dana = await signIn('dana@demo.local')
    const dMod = await dana.rpc('vm_can_moderate', { check_conversation_id: conv })
    expect(dMod.error, JSON.stringify(dMod.error)).toBeNull()
    expect(dMod.data, 'a viewer seat can moderate').toBe(false)
    const dPost = await dana.rpc('vm_can_post', { check_conversation_id: conv })
    expect(dPost.error, JSON.stringify(dPost.error)).toBeNull()
    expect(dPost.data, 'a viewer seat can post').toBe(false)
  })
})

describe('visual messaging: accept-first seats (20261007030000)', () => {
  // Being added to a conversation used to mean being IN it. Now a seat created
  // for someone else is a pending invitation that confers nothing until the
  // invitee accepts. demo-visual: alice = org owner (vm_can_manage), charlie
  // and dana = plain members. dana is each fixture conversation's admin.
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const svc = () => createClient(url, svcKey, { auth: { persistSession: false } })
  const convIds: string[] = []
  let org = ''
  let aliceId = ''
  let charlieId = ''
  let danaId = ''
  let alice: SupabaseClient
  let charlie: SupabaseClient
  let dana: SupabaseClient

  beforeAll(async () => {
    org = (await svc().from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    aliceId = await userIdOf('alice@demo.local')
    charlieId = await userIdOf('charlie@demo.local')
    danaId = await userIdOf('dana@demo.local')
    alice = await signIn('alice@demo.local')
    charlie = await signIn('charlie@demo.local')
    dana = await signIn('dana@demo.local')
  })
  afterAll(async () => {
    for (const id of convIds) await svc().from('vm_conversations').delete().eq('id', id)
  })

  /** A conversation whose only seat is dana's ACTIVE admin seat (service role: no JWT, so not forced pending). */
  const makeConv = async (title: string) => {
    const c = await svc().from('vm_conversations').insert({ org_id: org, title, created_by: danaId }).select('id').single()
    if (c.error) throw new Error(`fixture conversation failed: ${c.error.message}`)
    const id = c.data!.id as string
    convIds.push(id)
    const s = await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: id, user_id: danaId, role: 'admin', status: 'active' })
    if (s.error) throw new Error(`fixture admin seat failed: ${s.error.message}`)
    return id
  }
  const seatOf = async (conv: string, userId: string) =>
    (
      await svc()
        .from('vm_conversation_members')
        .select('status, role, invited_by')
        .eq('conversation_id', conv)
        .eq('user_id', userId)
        .maybeSingle()
    ).data
  const invite = async (client: SupabaseClient, conv: string, userId: string, role = 'participant') => {
    const r = await client.from('vm_conversation_members').insert({ org_id: org, conversation_id: conv, user_id: userId, role })
    expect(r.error, `fixture invite failed: ${JSON.stringify(r.error)}`).toBeNull()
  }

  it('a seat an admin creates for someone else is stored PENDING, with invited_by server-stamped', async () => {
    const conv = await makeConv('RLS fixture - invite is pending')
    // The client asks for ACTIVE and claims alice invited - both overridden.
    const ins = await dana.from('vm_conversation_members').insert({
      org_id: org,
      conversation_id: conv,
      user_id: charlieId,
      role: 'participant',
      status: 'active',
      invited_by: aliceId,
    })
    expect(ins.error, JSON.stringify(ins.error)).toBeNull()
    const seat = await seatOf(conv, charlieId)
    expect(seat?.status, 'an admin handed charlie an ACTIVE seat without asking').toBe('pending')
    expect(seat?.invited_by, 'invited_by was taken from the client').toBe(danaId)
  })

  it('an ORG MANAGER invite is pending too, not only a conversation admin invite', async () => {
    const conv = await makeConv('RLS fixture - manager invite')
    const ins = await alice
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'active' })
    expect(ins.error, JSON.stringify(ins.error)).toBeNull()
    expect((await seatOf(conv, charlieId))?.status).toBe('pending')
  })

  it('a pending invitee reads NOTHING of the conversation, but does read their own seat and the invitation', async () => {
    const conv = await makeConv('RLS fixture - pending reads nothing')
    await invite(dana, conv, charlieId)

    // CONTROL: dana, an active seat, does read it - so charlie's empties are exclusions.
    const dSees = await dana.from('vm_conversations').select('id').eq('id', conv)
    expect(dSees.data?.length, 'CONTROL: the admin cannot read her own conversation').toBe(1)

    const cConv = await charlie.from('vm_conversations').select('id').eq('id', conv)
    expect(cConv.error).toBeNull()
    expect(cConv.data, 'a pending invitee read the conversation').toEqual([])
    const roster = await charlie.from('vm_conversation_members').select('user_id').eq('conversation_id', conv)
    expect(roster.data?.map((r) => r.user_id), 'a pending invitee read the roster beyond their own seat').toEqual([charlieId])
    for (const fn of ['vm_is_conv_member', 'vm_can_post', 'vm_can_moderate', 'vm_is_conv_admin']) {
      const r = await charlie.rpc(fn, { check_conversation_id: conv })
      expect(r.error, `${fn}: ${JSON.stringify(r.error)}`).toBeNull()
      expect(r.data, `${fn} is true for a pending seat`).toBe(false)
    }

    const inv = await charlie.rpc('vm_my_pending_invites', { check_org_id: org })
    expect(inv.error, JSON.stringify(inv.error)).toBeNull()
    const rows = (inv.data ?? []) as { conversation_id: string; title: string; invited_by_name: string | null }[]
    const mine = rows.find((i) => i.conversation_id === conv)
    expect(mine, 'charlie cannot see his own invitation').toBeTruthy()
    expect(mine!.title).toBe('RLS fixture - pending reads nothing')
    expect(mine!.invited_by_name).toBe('Dana D')
    // Someone else's invitation is not listed to dana.
    const dInv = await dana.rpc('vm_my_pending_invites', { check_org_id: org })
    expect(((dInv.data ?? []) as { conversation_id: string }[]).some((i) => i.conversation_id === conv)).toBe(false)
  })

  it('NOBODY else can accept for the invitee: not the conversation admin, not the org owner', async () => {
    const conv = await makeConv('RLS fixture - no proxy accept')
    await invite(dana, conv, charlieId)
    const cases: [string, SupabaseClient][] = [
      ['dana (conv admin)', dana],
      ['alice (org owner)', alice],
    ]
    for (const [who, client] of cases) {
      const up = await client
        .from('vm_conversation_members')
        .update({ status: 'active' })
        .eq('conversation_id', conv)
        .eq('user_id', charlieId)
      expect(up.error?.message ?? '', `${who} accepted on charlie's behalf`).toContain('Only the invited person')
    }
    expect((await seatOf(conv, charlieId))?.status).toBe('pending')
  })

  it('the invitee accepts: the seat becomes active, the role is unchanged, and the conversation opens', async () => {
    const conv = await makeConv('RLS fixture - accept')
    await invite(dana, conv, charlieId, 'viewer')
    const acc = await charlie.rpc('vm_accept_conversation_invite', { check_conversation_id: conv })
    expect(acc.error, JSON.stringify(acc.error)).toBeNull()
    const seat = await seatOf(conv, charlieId)
    expect(seat?.status).toBe('active')
    expect(seat?.role, 'accepting changed the role').toBe('viewer')
    const sees = await charlie.from('vm_conversations').select('id').eq('id', conv)
    expect(sees.data?.length, 'accepted, yet still cannot read the conversation').toBe(1)

    const again = await charlie.rpc('vm_accept_conversation_invite', { check_conversation_id: conv })
    expect(again.error?.message ?? '', 'a second accept should refuse').toContain('No pending invitation')
    const notMine = await dana.rpc('vm_accept_conversation_invite', { check_conversation_id: conv })
    expect(notMine.error?.message ?? '', 'someone with no invitation accepted').toContain('No pending invitation')
  })

  it('the invitee declines: the seat is deleted, and can be re-invited', async () => {
    const conv = await makeConv('RLS fixture - decline')
    await invite(dana, conv, charlieId)
    const del = await charlie
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', charlieId)
      .eq('status', 'pending')
      .select('id')
    expect(del.error, JSON.stringify(del.error)).toBeNull()
    expect(del.data?.length, 'decline deleted nothing').toBe(1)
    expect(await seatOf(conv, charlieId)).toBeNull()
    await invite(dana, conv, charlieId)
    expect((await seatOf(conv, charlieId))?.status).toBe('pending')
  })

  it('a pre-ban stays a ban: it is not turned into an invitation', async () => {
    const conv = await makeConv('RLS fixture - pre-ban')
    const ins = await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'banned' })
    expect(ins.error, JSON.stringify(ins.error)).toBeNull()
    expect((await seatOf(conv, charlieId))?.status).toBe('banned')
  })

  it('a seat cannot be re-pointed at another person, even by the org owner', async () => {
    const conv = await makeConv('RLS fixture - no seat move')
    const up = await alice
      .from('vm_conversation_members')
      .update({ user_id: charlieId })
      .eq('conversation_id', conv)
      .eq('user_id', danaId)
    expect(up.error?.message ?? '', 'the org owner moved an active seat to charlie').toContain('cannot be moved')
    expect((await seatOf(conv, danaId))?.status, 'CONTROL: dana seat is intact').toBe('active')
    expect(await seatOf(conv, charlieId)).toBeNull()
  })

  it('a PENDING admin seat does not hold the admin floor open', async () => {
    const conv = await makeConv('RLS fixture - pending admin is no floor')
    await invite(dana, conv, charlieId, 'admin')
    expect((await seatOf(conv, charlieId))?.status, 'CONTROL: the second admin seat is pending').toBe('pending')
    const leave = await dana.from('vm_conversation_members').delete().eq('conversation_id', conv).eq('user_id', danaId)
    expect(leave.error?.message ?? '', 'the only ACTIVE admin left because a pending one was counted').toContain('at least one admin')
  })

  // ---- Found by the adversarial review of this migration (both reproduced
  // live before the fix): two ways to hand someone an ACTIVE seat unasked.
  it('UNBAN IS A RE-INVITE: banned -> active by an admin or the org owner lands PENDING, stamped with who did it', async () => {
    const cases: [string, SupabaseClient, () => string][] = [
      ['dana (conv admin)', dana, () => danaId],
      ['alice (org owner)', alice, () => aliceId],
    ]
    for (const [who, client, byId] of cases) {
      const conv = await makeConv(`RLS fixture - unban by ${who}`)
      const ins = await dana
        .from('vm_conversation_members')
        .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'banned' })
      expect(ins.error, JSON.stringify(ins.error)).toBeNull()
      expect((await seatOf(conv, charlieId))?.status, 'CONTROL: the seat starts banned').toBe('banned')
      const up = await client
        .from('vm_conversation_members')
        .update({ status: 'active' })
        .eq('conversation_id', conv)
        .eq('user_id', charlieId)
      expect(up.error, `${who}: ${JSON.stringify(up.error)}`).toBeNull()
      const seat = await seatOf(conv, charlieId)
      expect(seat?.status, `${who} forced charlie into the conversation by "unbanning" him`).toBe('pending')
      expect(seat?.invited_by, `${who}: the re-invite is not stamped with who sent it`).toBe(byId())
      const r = await charlie.rpc('vm_is_conv_member', { check_conversation_id: conv })
      expect(r.data, `${who}: charlie is a member without having accepted`).toBe(false)
    }
  })

  it('the same through an UPSERT on an existing banned row', async () => {
    const conv = await makeConv('RLS fixture - upsert unban')
    await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'banned' })
    const up = await dana
      .from('vm_conversation_members')
      .upsert(
        { org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'active' },
        { onConflict: 'conversation_id,user_id' },
      )
    expect(up.error, JSON.stringify(up.error)).toBeNull()
    expect((await seatOf(conv, charlieId))?.status, 'an upsert forced charlie in').toBe('pending')
  })

  it('a seat cannot be carried into a DIFFERENT conversation, even by the org owner', async () => {
    const convA = await makeConv('RLS fixture - seat move A')
    const convB = await makeConv('RLS fixture - seat move B')
    await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: convA, user_id: charlieId, role: 'participant', status: 'active' })
    const up = await alice
      .from('vm_conversation_members')
      .update({ conversation_id: convB })
      .eq('conversation_id', convA)
      .eq('user_id', charlieId)
    expect(up.error?.message ?? '', 'the org owner moved charlie into conversation B').toContain('another conversation')
    expect((await seatOf(convA, charlieId))?.status, 'CONTROL: the seat is still in A').toBe('active')
    expect(await seatOf(convB, charlieId)).toBeNull()
  })

  it('an admin may still BAN a pending invitee (only acceptance is the invitee’s alone)', async () => {
    const conv = await makeConv('RLS fixture - ban a pending invitee')
    await invite(dana, conv, charlieId)
    const up = await dana
      .from('vm_conversation_members')
      .update({ status: 'banned' })
      .eq('conversation_id', conv)
      .eq('user_id', charlieId)
    expect(up.error, JSON.stringify(up.error)).toBeNull()
    expect((await seatOf(conv, charlieId))?.status).toBe('banned')
  })

  it('your OWN seat is not an invitation: an open conversation self-join is active at once', async () => {
    const conv = await makeConv('RLS fixture - self-join stays instant')
    await svc().from('vm_conversations').update({ settings: { joinPolicy: 'open' } }).eq('id', conv)
    const j = await charlie.rpc('vm_join_conversation', { check_conversation_id: conv })
    expect(j.error, JSON.stringify(j.error)).toBeNull()
    expect((await seatOf(conv, charlieId))?.status).toBe('active')
  })
})

describe('visual messaging: decline and block (20261007050000)', () => {
  // A self-block (declining with a block, or blocking from an active seat) is
  // marked self_blocked, and nobody but the holder may lift it, re-invite over
  // it, or delete it. Silently: no error that would confirm the block to the
  // admin it is against. demo-visual: alice = org owner (vm_can_manage),
  // charlie and dana = plain members, dana admins each fixture conversation.
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const svc = () => createClient(url, svcKey, { auth: { persistSession: false } })
  const convIds: string[] = []
  let org = ''
  let aliceId = ''
  let charlieId = ''
  let danaId = ''
  let alice: SupabaseClient
  let charlie: SupabaseClient
  let dana: SupabaseClient

  beforeAll(async () => {
    org = (await svc().from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    aliceId = await userIdOf('alice@demo.local')
    charlieId = await userIdOf('charlie@demo.local')
    danaId = await userIdOf('dana@demo.local')
    alice = await signIn('alice@demo.local')
    charlie = await signIn('charlie@demo.local')
    dana = await signIn('dana@demo.local')
  })
  afterAll(async () => {
    for (const id of convIds) await svc().from('vm_conversations').delete().eq('id', id)
  })

  const makeConv = async (title: string) => {
    const c = await svc().from('vm_conversations').insert({ org_id: org, title, created_by: danaId }).select('id').single()
    if (c.error) throw new Error(`fixture conversation failed: ${c.error.message}`)
    const id = c.data!.id as string
    convIds.push(id)
    const s = await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: id, user_id: danaId, role: 'admin', status: 'active' })
    if (s.error) throw new Error(`fixture admin seat failed: ${s.error.message}`)
    return id
  }
  const seatOf = async (conv: string, userId: string) =>
    (
      await svc()
        .from('vm_conversation_members')
        .select('status, invited_by, self_blocked')
        .eq('conversation_id', conv)
        .eq('user_id', userId)
        .maybeSingle()
    ).data
  const invite = async (conv: string) => {
    const r = await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant' })
    expect(r.error, `fixture invite failed: ${JSON.stringify(r.error)}`).toBeNull()
    expect((await seatOf(conv, charlieId))?.status, 'CONTROL: the invitation is pending').toBe('pending')
  }
  /** charlie declines-and-blocks a fresh invitation; asserts it landed. */
  const declinedAndBlocked = async (title: string) => {
    const conv = await makeConv(title)
    await invite(conv)
    const r = await charlie.rpc('vm_decline_and_block_invite', { check_conversation_id: conv })
    expect(r.error, JSON.stringify(r.error)).toBeNull()
    const seat = await seatOf(conv, charlieId)
    expect(seat?.status, 'decline-and-block did not leave a banned seat').toBe('banned')
    expect(seat?.self_blocked, 'decline-and-block is not marked as a self-block').toBe(true)
    return conv
  }

  it('decline and block: the seat stays, banned and self-blocked; the invitation is gone and nothing is readable', async () => {
    const conv = await declinedAndBlocked('RLS fixture - decline and block')
    const inv = await charlie.rpc('vm_my_pending_invites', { check_org_id: org })
    expect(inv.error).toBeNull()
    expect(((inv.data ?? []) as { conversation_id: string }[]).some((i) => i.conversation_id === conv)).toBe(false)
    const sees = await charlie.from('vm_conversations').select('id').eq('id', conv)
    expect(sees.data, 'a blocked invitee reads the conversation').toEqual([])
    const again = await charlie.rpc('vm_decline_and_block_invite', { check_conversation_id: conv })
    expect(again.error?.message ?? '', 'a second decline-and-block should refuse').toContain('No pending invitation')
  })

  it('a re-invite over the block is refused with 23505 (which addMember swallows) and the block stands', async () => {
    const conv = await declinedAndBlocked('RLS fixture - re-invite over block')
    const r = await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant' })
    expect(r.error?.code).toBe('23505')
    expect((await seatOf(conv, charlieId))?.status).toBe('banned')
  })

  it('NOBODY else lifts it: admin and org owner updates to active, pending or self_blocked=false are silent no-ops', async () => {
    const conv = await declinedAndBlocked('RLS fixture - nobody lifts the block')
    const before = await seatOf(conv, charlieId)
    const cases: [string, SupabaseClient][] = [
      ['dana (conv admin)', dana],
      ['alice (org owner)', alice],
    ]
    const patches: Record<string, unknown>[] = [
      { status: 'active' },
      { status: 'pending' },
      { self_blocked: false },
      { status: 'active', self_blocked: false },
      { invited_by: aliceId },
    ]
    for (const [who, client] of cases) {
      for (const patch of patches) {
        const up = await client
          .from('vm_conversation_members')
          .update(patch)
          .eq('conversation_id', conv)
          .eq('user_id', charlieId)
        expect(up.error, `${who} ${JSON.stringify(patch)}: the refusal must be SILENT - ${JSON.stringify(up.error)}`).toBeNull()
        expect(await seatOf(conv, charlieId), `${who} ${JSON.stringify(patch)} changed the self-block`).toEqual(before)
      }
    }
  })

  it('the same through an UPSERT', async () => {
    const conv = await declinedAndBlocked('RLS fixture - upsert over block')
    const up = await dana
      .from('vm_conversation_members')
      .upsert(
        { org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'active', self_blocked: false },
        { onConflict: 'conversation_id,user_id' },
      )
    expect(up.error, JSON.stringify(up.error)).toBeNull()
    const seat = await seatOf(conv, charlieId)
    expect(seat?.status, 'an upsert lifted the block').toBe('banned')
    expect(seat?.self_blocked).toBe(true)
  })

  it('NOBODY else deletes it: admin and org owner deletes are silently skipped, even inside a multi-row delete', async () => {
    const conv = await declinedAndBlocked('RLS fixture - nobody erases the block')
    const cases: [string, SupabaseClient][] = [
      ['dana (conv admin)', dana],
      ['alice (org owner)', alice],
    ]
    for (const [who, client] of cases) {
      const del = await client
        .from('vm_conversation_members')
        .delete()
        .eq('conversation_id', conv)
        .eq('user_id', charlieId)
        .select('id')
      expect(del.error, `${who}: ${JSON.stringify(del.error)}`).toBeNull()
      expect(del.data, `${who} deleted the self-block`).toEqual([])
      expect((await seatOf(conv, charlieId))?.self_blocked, `${who}: the block is gone`).toBe(true)
    }
    // CONTROL: the same admin CAN delete an ordinary seat in the same statement,
    // so the empty result above is the guard, not RLS hiding the row.
    const extra = await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: aliceId, role: 'participant', status: 'active' })
    expect(extra.error, JSON.stringify(extra.error)).toBeNull()
    const ctl = await dana.from('vm_conversation_members').delete().eq('conversation_id', conv).neq('user_id', danaId).select('user_id')
    expect(ctl.error, JSON.stringify(ctl.error)).toBeNull()
    expect(ctl.data?.map((r) => r.user_id), 'CONTROL: dana could not delete an ordinary seat').toEqual([aliceId])
    expect((await seatOf(conv, charlieId))?.self_blocked, 'the multi-row delete took the block with it').toBe(true)
  })

  it('blocking from an ACTIVE seat is a self-block too: an admin unban no longer re-invites', async () => {
    const conv = await makeConv('RLS fixture - active self-block')
    const seat = await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'active' })
    expect(seat.error, JSON.stringify(seat.error)).toBeNull()
    const b = await charlie.from('vm_conversation_members').update({ status: 'banned' }).eq('conversation_id', conv).eq('user_id', charlieId)
    expect(b.error, JSON.stringify(b.error)).toBeNull()
    expect((await seatOf(conv, charlieId))?.self_blocked).toBe(true)
    const up = await dana.from('vm_conversation_members').update({ status: 'active' }).eq('conversation_id', conv).eq('user_id', charlieId)
    expect(up.error).toBeNull()
    expect((await seatOf(conv, charlieId))?.status, 'an admin turned a self-block into a re-invite').toBe('banned')
  })

  it('UNBLOCK: the holder deletes their own self-blocked seat, after which an invite works again', async () => {
    const conv = await declinedAndBlocked('RLS fixture - unblock')
    const del = await charlie.from('vm_conversation_members').delete().eq('conversation_id', conv).eq('user_id', charlieId).select('id')
    expect(del.error, JSON.stringify(del.error)).toBeNull()
    expect(del.data?.length, 'the holder could not unblock').toBe(1)
    await invite(conv)
  })

  it('a block cannot be FORGED: an admin-inserted banned seat is a moderation ban, not a self-block', async () => {
    const conv = await makeConv('RLS fixture - forged block')
    const ins = await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'banned', self_blocked: true })
    expect(ins.error, JSON.stringify(ins.error)).toBeNull()
    const seat = await seatOf(conv, charlieId)
    expect(seat?.status, 'CONTROL: the row exists and is banned').toBe('banned')
    expect(seat?.self_blocked).toBe(false)
  })

  it('ALSO FIXED: a person banned BY A MODERATOR can no longer delete their own seat and rejoin by link', async () => {
    const conv = await makeConv('RLS fixture - moderation ban sticks')
    await svc().from('vm_conversations').update({ settings: { joinPolicy: 'open' } }).eq('id', conv)
    const ban = await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'banned' })
    expect(ban.error, JSON.stringify(ban.error)).toBeNull()
    expect((await seatOf(conv, charlieId))?.self_blocked, 'CONTROL: this is a moderation ban').toBe(false)
    const del = await charlie.from('vm_conversation_members').delete().eq('conversation_id', conv).eq('user_id', charlieId)
    expect(del.error?.message ?? '', 'the banned person erased their own ban').toContain('cannot remove a ban')
    const j = await charlie.rpc('vm_join_conversation', { check_conversation_id: conv })
    expect(j.error?.message ?? '', 'the banned person rejoined by link').toContain('cannot join')
    // The admin still lifts a moderation ban as before: a pending re-invite.
    const up = await dana.from('vm_conversation_members').update({ status: 'active' }).eq('conversation_id', conv).eq('user_id', charlieId)
    expect(up.error).toBeNull()
    expect((await seatOf(conv, charlieId))?.status).toBe('pending')
  })

  it('deleting the CONVERSATION still works with a self-blocked seat in it (the cascade passes the guard)', async () => {
    const conv = await declinedAndBlocked('RLS fixture - cascade through a block')
    const del = await dana.from('vm_conversations').delete().eq('id', conv).select('id')
    expect(del.error, JSON.stringify(del.error)).toBeNull()
    expect(del.data?.length, 'the admin could not delete her conversation').toBe(1)
    expect(await seatOf(conv, charlieId), 'the self-blocked seat outlived its conversation').toBeNull()
  })
})

describe('visual messaging: the unblock list, and invited_by is server-stamped everywhere (20261008010000)', () => {
  // demo-visual: alice = org owner (vm_can_manage), charlie and dana = plain
  // members, dana admins each fixture conversation.
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const svc = () => createClient(url, svcKey, { auth: { persistSession: false } })
  const convIds: string[] = []
  let org = ''
  let aliceId = ''
  let charlieId = ''
  let danaId = ''
  let alice: SupabaseClient
  let charlie: SupabaseClient
  let dana: SupabaseClient

  beforeAll(async () => {
    org = (await svc().from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    aliceId = await userIdOf('alice@demo.local')
    charlieId = await userIdOf('charlie@demo.local')
    danaId = await userIdOf('dana@demo.local')
    alice = await signIn('alice@demo.local')
    charlie = await signIn('charlie@demo.local')
    dana = await signIn('dana@demo.local')
  })
  afterAll(async () => {
    for (const id of convIds) await svc().from('vm_conversations').delete().eq('id', id)
  })

  const makeConv = async (title: string) => {
    const c = await svc().from('vm_conversations').insert({ org_id: org, title, created_by: danaId }).select('id').single()
    if (c.error) throw new Error(`fixture conversation failed: ${c.error.message}`)
    const id = c.data!.id as string
    convIds.push(id)
    const s = await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: id, user_id: danaId, role: 'admin', status: 'active' })
    if (s.error) throw new Error(`fixture admin seat failed: ${s.error.message}`)
    return id
  }
  const seatOf = async (conv: string, userId: string) =>
    (
      await svc()
        .from('vm_conversation_members')
        .select('status, role, invited_by, self_blocked')
        .eq('conversation_id', conv)
        .eq('user_id', userId)
        .maybeSingle()
    ).data
  const blockedList = async (client: SupabaseClient) => {
    const r = await client.rpc('vm_my_blocked_conversations', { check_org_id: org })
    expect(r.error, JSON.stringify(r.error)).toBeNull()
    return (r.data ?? []) as { conversation_id: string; title: string; blocked_at: string }[]
  }

  it('the unblock list shows my OWN self-blocks with their titles, and nothing else', async () => {
    const mine = await makeConv('RLS fixture - listed self-block')
    const modBan = await makeConv('RLS fixture - moderation ban is not listed')
    const invite = await dana.from('vm_conversation_members').insert({ org_id: org, conversation_id: mine, user_id: charlieId, role: 'participant' })
    expect(invite.error, JSON.stringify(invite.error)).toBeNull()
    const blk = await charlie.rpc('vm_decline_and_block_invite', { check_conversation_id: mine })
    expect(blk.error, JSON.stringify(blk.error)).toBeNull()
    const ban = await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: modBan, user_id: charlieId, role: 'participant', status: 'banned' })
    expect(ban.error, JSON.stringify(ban.error)).toBeNull()

    const list = await blockedList(charlie)
    const hit = list.find((b) => b.conversation_id === mine)
    expect(hit, 'my own self-block is not listed').toBeTruthy()
    expect(hit!.title).toBe('RLS fixture - listed self-block')
    expect(list.some((b) => b.conversation_id === modBan), 'a MODERATION ban is listed as mine to lift').toBe(false)
    // Someone else's self-block is not listed to dana, the admin it is against.
    expect((await blockedList(dana)).some((b) => b.conversation_id === mine), 'the admin sees charlie’s block').toBe(false)
  })

  it('UNBLOCK as the page does it: delete my self-blocked seat; it leaves the list and an invite works again', async () => {
    const conv = await makeConv('RLS fixture - unblock from the list')
    await dana.from('vm_conversation_members').insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant' })
    await charlie.rpc('vm_decline_and_block_invite', { check_conversation_id: conv })
    expect((await blockedList(charlie)).some((b) => b.conversation_id === conv), 'CONTROL: listed before unblock').toBe(true)
    const del = await charlie
      .from('vm_conversation_members')
      .delete()
      .eq('conversation_id', conv)
      .eq('user_id', charlieId)
      .eq('status', 'banned')
      .eq('self_blocked', true)
      .select('id')
    expect(del.error, JSON.stringify(del.error)).toBeNull()
    expect(del.data?.length, 'unblock deleted nothing').toBe(1)
    expect((await blockedList(charlie)).some((b) => b.conversation_id === conv)).toBe(false)
    const again = await dana.from('vm_conversation_members').insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant' })
    expect(again.error, JSON.stringify(again.error)).toBeNull()
    expect((await seatOf(conv, charlieId))?.status).toBe('pending')
  })

  it('an ORG MANAGER can no longer rewrite who an invitation is from', async () => {
    const conv = await makeConv('RLS fixture - manager invited_by pin')
    await dana.from('vm_conversation_members').insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant' })
    expect((await seatOf(conv, charlieId))?.invited_by, 'CONTROL: dana sent the invitation').toBe(danaId)
    const up = await alice
      .from('vm_conversation_members')
      .update({ role: 'viewer', invited_by: aliceId })
      .eq('conversation_id', conv)
      .eq('user_id', charlieId)
    expect(up.error, JSON.stringify(up.error)).toBeNull()
    const seat = await seatOf(conv, charlieId)
    expect(seat?.role, 'CONTROL: the manager update itself landed').toBe('viewer')
    expect(seat?.invited_by, 'an org manager rewrote who the invitation is from').toBe(danaId)
    const inv = await charlie.rpc('vm_my_pending_invites', { check_org_id: org })
    const shown = ((inv.data ?? []) as { conversation_id: string; invited_by_name: string | null }[]).find((i) => i.conversation_id === conv)
    expect(shown?.invited_by_name).toBe('Dana D')
  })

  it('a manager RE-INVITE is still stamped with the manager (the pin does not break the unban path)', async () => {
    const conv = await makeConv('RLS fixture - manager reinvite stamp')
    await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'participant', status: 'banned' })
    const up = await alice
      .from('vm_conversation_members')
      .update({ status: 'active', invited_by: danaId })
      .eq('conversation_id', conv)
      .eq('user_id', charlieId)
    expect(up.error, JSON.stringify(up.error)).toBeNull()
    const seat = await seatOf(conv, charlieId)
    expect(seat?.status).toBe('pending')
    expect(seat?.invited_by, 'the re-invite took the client’s invited_by').toBe(aliceId)
  })

  it('your OWN seat records nobody as the inviter, whatever the client sends', async () => {
    const c = await dana.from('vm_conversations').insert({ org_id: org, title: 'RLS fixture - own seat invited_by', created_by: danaId }).select('id').single()
    expect(c.error, JSON.stringify(c.error)).toBeNull()
    const conv = c.data!.id as string
    convIds.push(conv)
    const own = await dana
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: danaId, role: 'admin', invited_by: aliceId })
    expect(own.error, JSON.stringify(own.error)).toBeNull()
    const seat = await seatOf(conv, danaId)
    expect(seat?.status, 'CONTROL: the creator bootstrap seat landed active').toBe('active')
    expect(seat?.invited_by, 'an own seat kept a client-chosen inviter').toBeNull()
  })
})

describe('visual messaging: a VIEWER may react, nobody without an active seat may (20261014020000)', () => {
  // Founder decision 2026-10-14: a reaction is not a post. vm_reactions_insert_own
  // now requires vm_can_react (active seat of ANY role, not self-blocked, still an
  // org member) instead of vm_can_post. demo-visual: charlie and dana = plain
  // members, dana admins each fixture conversation and authors its layer; eve is
  // NOT a member of demo-visual.
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const svc = () => createClient(url, svcKey, { auth: { persistSession: false } })
  const convIds: string[] = []
  let org = ''
  let charlieId = ''
  let danaId = ''
  let eveId = ''
  let charlie: SupabaseClient
  let dana: SupabaseClient
  let eve: SupabaseClient
  let moderatorGrantId: string | null = null

  beforeAll(async () => {
    org = (await svc().from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    charlieId = await userIdOf('charlie@demo.local')
    danaId = await userIdOf('dana@demo.local')
    eveId = await userIdOf('eve@demo.local')
    charlie = await signIn('charlie@demo.local')
    dana = await signIn('dana@demo.local')
    eve = await signIn('eve@demo.local')
    const eveMember = await svc().from('org_members').select('user_id').eq('org_id', org).eq('user_id', eveId)
    expect(eveMember.error).toBeNull()
    expect(eveMember.data, 'CONTROL: eve must NOT be a demo-visual member for the non-member case').toEqual([])
  })
  afterAll(async () => {
    if (moderatorGrantId) await svc().from('module_roles').delete().eq('id', moderatorGrantId)
    for (const id of convIds) await svc().from('vm_conversations').delete().eq('id', id)
  })

  /** A conversation dana admins, with one root layer dana authored. */
  const makeConvWithLayer = async (title: string) => {
    const c = await svc().from('vm_conversations').insert({ org_id: org, title, created_by: danaId }).select('id').single()
    if (c.error) throw new Error(`fixture conversation failed: ${c.error.message}`)
    const conv = c.data!.id as string
    convIds.push(conv)
    const s = await svc()
      .from('vm_conversation_members')
      .insert({ org_id: org, conversation_id: conv, user_id: danaId, role: 'admin', status: 'active' })
    if (s.error) throw new Error(`fixture admin seat failed: ${s.error.message}`)
    const l = await svc()
      .from('vm_layers')
      .insert({ org_id: org, conversation_id: conv, author_id: danaId, path: 'server-assigned', content: {} })
      .select('id')
      .single()
    if (l.error) throw new Error(`fixture layer failed: ${l.error.message}`)
    return { conv, layer: l.data!.id as string }
  }
  const seat = async (conv: string, userId: string, role: string, status: string) => {
    const r = await svc().from('vm_conversation_members').insert({ org_id: org, conversation_id: conv, user_id: userId, role, status })
    if (r.error) throw new Error(`fixture seat failed: ${r.error.message}`)
  }
  const react = (client: SupabaseClient, conv: string, layer: string, userId: string) =>
    client.from('vm_reactions').insert({ org_id: org, conversation_id: conv, layer_id: layer, user_id: userId, kind: 'heart' })
  const reactionsOn = async (layer: string) =>
    ((await svc().from('vm_reactions').select('user_id').eq('layer_id', layer)).data ?? []).map((r) => r.user_id as string)

  it('a VIEWER reacts, and can take it back - but still cannot post', async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - viewer reacts')
    await seat(conv, charlieId, 'viewer', 'active')
    const r = await react(charlie, conv, layer, charlieId)
    expect(r.error, `a viewer could not react: ${JSON.stringify(r.error)}`).toBeNull()
    expect(await reactionsOn(layer)).toEqual([charlieId])
    // The role list dropped for reactions is intact for layers.
    const post = await charlie.from('vm_layers').insert({
      org_id: org,
      conversation_id: conv,
      parent_layer_id: layer,
      author_id: charlieId,
      path: 'server-assigned',
      content: {},
    })
    expect(post.error?.code, 'a viewer posted a layer').toBe('42501')
    const del = await charlie.from('vm_reactions').delete().eq('layer_id', layer).eq('user_id', charlieId).select('id')
    expect(del.error, JSON.stringify(del.error)).toBeNull()
    expect(del.data?.length, 'a viewer could not remove their own reaction').toBe(1)
    expect(await reactionsOn(layer)).toEqual([])
  })

  it('a participant still reacts (unchanged)', async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - participant reacts')
    await seat(conv, charlieId, 'participant', 'active')
    const r = await react(charlie, conv, layer, charlieId)
    expect(r.error, JSON.stringify(r.error)).toBeNull()
    expect(await reactionsOn(layer)).toEqual([charlieId])
  })

  it('a PENDING invitee cannot react', async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - pending cannot react')
    const inv = await dana.from('vm_conversation_members').insert({ org_id: org, conversation_id: conv, user_id: charlieId, role: 'viewer' })
    expect(inv.error, JSON.stringify(inv.error)).toBeNull()
    const s = await svc().from('vm_conversation_members').select('status').eq('conversation_id', conv).eq('user_id', charlieId).single()
    expect(s.data?.status, 'CONTROL: the invitation is pending').toBe('pending')
    const r = await react(charlie, conv, layer, charlieId)
    expect(r.error?.code, 'a pending invitee reacted').toBe('42501')
    expect(await reactionsOn(layer)).toEqual([])
  })

  it('a moderation-BANNED seat cannot react', async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - banned cannot react')
    await seat(conv, charlieId, 'viewer', 'banned')
    const r = await react(charlie, conv, layer, charlieId)
    expect(r.error?.code, 'a banned seat reacted').toBe('42501')
    expect(await reactionsOn(layer)).toEqual([])
  })

  it('a SELF-BLOCKED seat cannot react', async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - self-blocked cannot react')
    await seat(conv, charlieId, 'viewer', 'active')
    const b = await charlie.from('vm_conversation_members').update({ status: 'banned' }).eq('conversation_id', conv).eq('user_id', charlieId)
    expect(b.error, JSON.stringify(b.error)).toBeNull()
    const s = await svc().from('vm_conversation_members').select('self_blocked').eq('conversation_id', conv).eq('user_id', charlieId).single()
    expect(s.data?.self_blocked, 'CONTROL: the seat is self-blocked').toBe(true)
    const r = await react(charlie, conv, layer, charlieId)
    expect(r.error?.code, 'a self-blocked seat reacted').toBe('42501')
    expect(await reactionsOn(layer)).toEqual([])
  })

  it("a self-blocked org-level MODERATOR cannot react (vm_is_conv_member's moderator arm is not reused)", async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - blocked moderator cannot react')
    const g = await svc()
      .from('module_roles')
      .insert({ org_id: org, user_id: charlieId, module_key: 'visual-messaging', role: 'moderator' })
      .select('id')
      .single()
    if (g.error) throw new Error(`fixture moderator grant failed: ${g.error.message}`)
    moderatorGrantId = g.data!.id as string
    try {
      await seat(conv, charlieId, 'viewer', 'active')
      const b = await charlie.from('vm_conversation_members').update({ status: 'banned' }).eq('conversation_id', conv).eq('user_id', charlieId)
      expect(b.error, JSON.stringify(b.error)).toBeNull()
      // CONTROL: the moderator arm is live for him - he still READS the layer -
      // so the refusal below is vm_can_react's doing, not a dead grant.
      const sees = await charlie.from('vm_layers').select('id').eq('id', layer)
      expect(sees.data?.length, 'CONTROL: the org moderator no longer reads the layer').toBe(1)
      const r = await react(charlie, conv, layer, charlieId)
      expect(r.error?.code, 'a self-blocked org moderator reacted').toBe('42501')
      expect(await reactionsOn(layer)).toEqual([])
    } finally {
      await svc().from('module_roles').delete().eq('id', moderatorGrantId)
      moderatorGrantId = null
    }
  })

  it('an active seat held by someone NOT in the org cannot react', async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - non-member cannot react')
    await seat(conv, eveId, 'viewer', 'active')
    const s = await svc().from('vm_conversation_members').select('status').eq('conversation_id', conv).eq('user_id', eveId).single()
    expect(s.data?.status, 'CONTROL: the leftover seat is active').toBe('active')
    const r = await react(eve, conv, layer, eveId)
    expect(r.error?.code, 'a non-member with a leftover seat reacted').toBe('42501')
    expect(await reactionsOn(layer)).toEqual([])
  })

  it('a viewer cannot react AS someone else', async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - no forged reactor')
    await seat(conv, charlieId, 'viewer', 'active')
    const r = await react(charlie, conv, layer, danaId)
    expect(r.error?.code, 'charlie inserted a reaction as dana').toBe('42501')
    expect(await reactionsOn(layer)).toEqual([])
  })

  it('a seat in conversation A does not reach a layer in conversation B, whatever conversation_id is sent', async () => {
    const a = await makeConvWithLayer('RLS fixture - cross conv A')
    const b = await makeConvWithLayer('RLS fixture - cross conv B')
    await seat(a.conv, charlieId, 'viewer', 'active')
    const r = await react(charlie, a.conv, b.layer, charlieId)
    expect(r.error?.code, "a seat in A reacted to B's layer").toBe('42501')
    expect(await reactionsOn(b.layer)).toEqual([])
    // CONTROL: the same seat reacts to A's own layer.
    const ok = await react(charlie, a.conv, a.layer, charlieId)
    expect(ok.error, JSON.stringify(ok.error)).toBeNull()
  })

  it("a viewer cannot delete someone else's reaction", async () => {
    const { conv, layer } = await makeConvWithLayer('RLS fixture - viewer cannot delete others')
    await seat(conv, charlieId, 'viewer', 'active')
    const d = await react(dana, conv, layer, danaId)
    expect(d.error, `CONTROL: dana could not react: ${JSON.stringify(d.error)}`).toBeNull()
    const del = await charlie.from('vm_reactions').delete().eq('layer_id', layer).eq('user_id', danaId).select('id')
    expect(del.error).toBeNull()
    expect(del.data, "a viewer deleted dana's reaction").toEqual([])
    expect(await reactionsOn(layer)).toEqual([danaId])
  })
})

describe('visual messaging: a seat needs the MODULE ROLE, and nobody credits a row to someone else (20261015010000)', () => {
  // docs/19 founder decision 1 (full symmetry), applied to visual messaging.
  // The subject is a THROWAWAY probe account, not a seeded user: revoking a
  // seeded user's grant mid-run would break any other suite (or a concurrent
  // e2e run) that signs in as them. demo-visual: alice = org owner (a manager),
  // dana = plain member holding the vm `member` grant.
  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  const svc = () => createClient(url, svcKey, { auth: { persistSession: false } })
  const raw = postgres(ownerDbUrl, { prepare: false, max: 1 })
  const convIds: string[] = []
  const probeIds: string[] = []
  let org = ''
  let aliceId = ''
  let danaId = ''
  let probeId = ''
  let alice: SupabaseClient
  let dana: SupabaseClient
  let probe: SupabaseClient

  const makeProbeUser = async (label: string) => {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const email = `vm-role-${label}-${tag}@demo.local`
    const u = await svc().auth.admin.createUser({ email, password: 'password123', email_confirm: true })
    if (u.error) throw new Error(`createUser: ${u.error.message}`)
    probeIds.push(u.data.user!.id)
    return { id: u.data.user!.id, email }
  }
  const grantRole = async (userId: string) => {
    const g = await svc().from('module_roles').insert({ org_id: org, user_id: userId, module_key: 'visual-messaging', role: 'member' })
    if (g.error) throw new Error(`grant: ${g.error.message}`)
  }
  const revokeRole = async (userId: string) => {
    const r = await svc().from('module_roles').delete().eq('org_id', org).eq('user_id', userId).eq('module_key', 'visual-messaging')
    if (r.error) throw new Error(`revoke: ${r.error.message}`)
  }
  const makeConv = async (title: string, createdBy: string) => {
    const c = await svc().from('vm_conversations').insert({ org_id: org, title, created_by: createdBy }).select('id').single()
    if (c.error) throw new Error(`fixture conversation failed: ${c.error.message}`)
    const conv = c.data!.id as string
    convIds.push(conv)
    const l = await svc()
      .from('vm_layers')
      .insert({ org_id: org, conversation_id: conv, author_id: danaId, path: 'server-assigned', content: {} })
      .select('id')
      .single()
    if (l.error) throw new Error(`fixture layer failed: ${l.error.message}`)
    return { conv, layer: l.data!.id as string }
  }
  const seat = async (conv: string, userId: string, role: string) => {
    const r = await svc().from('vm_conversation_members').insert({ org_id: org, conversation_id: conv, user_id: userId, role, status: 'active' })
    if (r.error) throw new Error(`fixture seat failed: ${r.error.message}`)
  }

  beforeAll(async () => {
    org = (await svc().from('orgs').select('id').eq('slug', 'demo-visual').single()).data!.id as string
    aliceId = await userIdOf('alice@demo.local')
    danaId = await userIdOf('dana@demo.local')
    alice = await signIn('alice@demo.local')
    dana = await signIn('dana@demo.local')
    const p = await makeProbeUser('subject')
    probeId = p.id
    const m = await svc().from('org_members').insert({ org_id: org, user_id: probeId, role: 'member', status: 'active' })
    if (m.error) throw new Error(`probe membership: ${m.error.message}`)
    const st = await svc().from('org_members').select('status').eq('org_id', org).eq('user_id', probeId).single()
    expect(st.data?.status, 'CONTROL: the probe is an ACTIVE org member').toBe('active')
    await grantRole(probeId)
    probe = await signIn(p.email)
  })
  afterAll(async () => {
    try {
      for (const id of convIds) await svc().from('vm_conversations').delete().eq('id', id)
      for (const id of probeIds) {
        const { error } = await svc().auth.admin.deleteUser(id)
        expect(error, `could not delete probe ${id}: ${error?.message}`).toBeNull()
      }
    } finally {
      await raw.end()
    }
  })

  it('vm_is_module_member answers EXACTLY as before for every seeded user in every org', async () => {
    // The function is now a wrapper over vm_user_is_module_member. The old
    // expression is still callable, so compare the two as each real user.
    const users = await raw<{ id: string }[]>`select id from auth.users where email like '%@demo.local' and email not like 'vm-role-%'`
    const orgs = await raw<{ id: string }[]>`select id from public.orgs`
    expect(users.length, 'CONTROL: seeded users exist').toBeGreaterThan(5)
    const mismatches: string[] = []
    let trues = 0
    for (const u of users) {
      await raw.begin(async (tx) => {
        await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: u.id, role: 'authenticated' })}, true)`
        const rows = await tx<{ org: string; now: boolean; old: boolean }[]>`
          select o.id as org, public.vm_is_module_member(o.id) as now,
                 (public.has_module_role(o.id, 'visual-messaging', 'member') or public.vm_can_moderate_org(o.id)) as old
          from public.orgs o`
        for (const r of rows) {
          if (r.now) trues++
          if (r.now !== r.old) mismatches.push(`${u.id}/${r.org}: now=${r.now} old=${r.old}`)
        }
      })
    }
    expect(mismatches).toEqual([])
    expect(trues, 'CONTROL: some user really is a module member somewhere').toBeGreaterThan(0)
    expect(orgs.length).toBeGreaterThan(1)
  })

  it('an org member whose vm ROLE is revoked loses the conversation; restoring the role restores it', async () => {
    const { conv, layer } = await makeConvWithLayerFor('RLS fixture - role revoked')
    await seat(conv, probeId, 'participant')
    // CONTROL: with the role, the seat works for read, react and post.
    expect((await probe.from('vm_layers').select('id').eq('id', layer)).data?.length, 'CONTROL: probe cannot read with the role').toBe(1)
    const r1 = await probe.from('vm_reactions').insert({ org_id: org, conversation_id: conv, layer_id: layer, user_id: probeId, kind: 'heart' })
    expect(r1.error, `CONTROL: probe cannot react with the role: ${JSON.stringify(r1.error)}`).toBeNull()

    await revokeRole(probeId)
    try {
      const st = await svc().from('org_members').select('status').eq('org_id', org).eq('user_id', probeId).single()
      expect(st.data?.status, 'CONTROL: still an active org member - only the ROLE changed').toBe('active')
      expect((await probe.from('vm_layers').select('id').eq('id', layer)).data, 'a role-less seat still reads layers').toEqual([])
      expect((await probe.from('vm_conversations').select('id').eq('id', conv)).data, 'a role-less seat still reads the conversation').toEqual([])
      const r2 = await probe.from('vm_reactions').insert({ org_id: org, conversation_id: conv, layer_id: layer, user_id: probeId, kind: 'laugh' })
      expect(r2.error?.code, 'a role-less seat reacted').toBe('42501')
      const p2 = await probe.from('vm_layers').insert({
        org_id: org, conversation_id: conv, parent_layer_id: layer, author_id: probeId, path: 'server-assigned', content: {},
      })
      expect(p2.error?.code, 'a role-less seat posted').toBe('42501')
    } finally {
      await grantRole(probeId)
    }
    expect((await probe.from('vm_layers').select('id').eq('id', layer)).data?.length, 'restoring the role did not restore access').toBe(1)
  })

  it("the CREATOR arm needs the role too: a role-less creator stops reading their conversation", async () => {
    const { conv } = await makeConv('RLS fixture - role-less creator', probeId)
    expect((await probe.from('vm_conversations').select('id').eq('id', conv)).data?.length, 'CONTROL: the creator reads it with the role').toBe(1)
    await revokeRole(probeId)
    try {
      expect((await probe.from('vm_conversations').select('id').eq('id', conv)).data, 'a role-less creator still reads it').toEqual([])
      const s = await probe
        .from('vm_conversation_members')
        .insert({ org_id: org, conversation_id: conv, user_id: probeId, role: 'admin', status: 'active' })
      expect(s.error, 'a role-less creator re-seated themselves as admin').not.toBeNull()
    } finally {
      await grantRole(probeId)
    }
  })

  it('the last-admin floor: a role-less admin seat no longer props it open', async () => {
    const { conv } = await makeConv('RLS fixture - role-less admin and the floor', danaId)
    await seat(conv, danaId, 'admin')
    await seat(conv, probeId, 'admin')
    await revokeRole(probeId)
    try {
      const leave = await dana.from('vm_conversation_members').delete().eq('conversation_id', conv).eq('user_id', danaId)
      expect(leave.error?.message ?? '', 'the only EFFECTIVE admin left while a role-less admin was seated').toContain('at least one admin')
    } finally {
      await grantRole(probeId)
    }
    // CONTROL: with the role back, the second admin counts and dana may leave.
    const ok = await dana.from('vm_conversation_members').delete().eq('conversation_id', conv).eq('user_id', danaId).select('id')
    expect(ok.error, JSON.stringify(ok.error)).toBeNull()
    expect(ok.data?.length).toBe(1)
  })

  it('a MANAGER cannot INSERT a reaction, layer or conversation credited to someone else - but still can as themselves', async () => {
    const { conv, layer } = await makeConv('RLS fixture - manager forgery insert', danaId)
    const fr = await alice.from('vm_reactions').insert({ org_id: org, conversation_id: conv, layer_id: layer, user_id: danaId, kind: 'heart' })
    expect(fr.error?.code, 'alice reacted as dana').toBe('42501')
    const fl = await alice.from('vm_layers').insert({
      org_id: org, conversation_id: conv, parent_layer_id: layer, author_id: danaId, path: 'server-assigned', content: {},
    })
    expect(fl.error?.code, 'alice posted as dana').toBe('42501')
    const fc = await alice.from('vm_conversations').insert({ org_id: org, title: 'RLS fixture - forged creator', created_by: danaId })
    expect(fc.error?.code, 'alice created a conversation as dana').toBe('42501')
    // CONTROL: the same manager, crediting herself, is unaffected.
    const ok = await alice.from('vm_reactions').insert({ org_id: org, conversation_id: conv, layer_id: layer, user_id: aliceId, kind: 'heart' })
    expect(ok.error, `CONTROL: the manager lost her own INSERT: ${JSON.stringify(ok.error)}`).toBeNull()
  })

  it('a MANAGER cannot UPDATE a row onto someone else (author, reactor, layer, creator are pinned); other manager edits still land', async () => {
    const a = await makeConv('RLS fixture - manager forgery update A', danaId)
    const b = await makeConv('RLS fixture - manager forgery update B', danaId)
    const rx = await svc()
      .from('vm_reactions')
      .insert({ org_id: org, conversation_id: a.conv, layer_id: a.layer, user_id: danaId, kind: 'heart' })
      .select('id')
      .single()
    if (rx.error) throw new Error(rx.error.message)

    await alice.from('vm_layers').update({ author_id: aliceId }).eq('id', a.layer)
    await alice.from('vm_reactions').update({ user_id: aliceId, layer_id: b.layer }).eq('id', rx.data!.id)
    await alice.from('vm_conversations').update({ created_by: aliceId, title: 'RLS fixture - renamed by manager' }).eq('id', a.conv)

    const layer = (await svc().from('vm_layers').select('author_id').eq('id', a.layer).single()).data
    expect(layer?.author_id, 'a manager re-credited a layer').toBe(danaId)
    const reaction = (await svc().from('vm_reactions').select('user_id, layer_id').eq('id', rx.data!.id).single()).data
    expect(reaction, 'a manager moved or re-credited a reaction').toEqual({ user_id: danaId, layer_id: a.layer })
    const c = (await svc().from('vm_conversations').select('created_by, title').eq('id', a.conv).single()).data
    expect(c?.created_by, 'a manager re-credited a conversation').toBe(danaId)
    expect(c?.title, 'CONTROL: the manager lost UPDATE altogether').toBe('RLS fixture - renamed by manager')
  })

  it("LANDMINE CLOSED: deleting the account of someone who CREATED a conversation succeeds, and the conversation survives with no creator", async () => {
    const creator = await makeProbeUser('creator')
    const { conv } = await makeConv('RLS fixture - creator account deleted', creator.id)
    const del = await svc().auth.admin.deleteUser(creator.id)
    expect(del.error, `deleting a conversation creator failed: ${del.error?.message}`).toBeNull()
    probeIds.splice(probeIds.indexOf(creator.id), 1)
    const c = (await svc().from('vm_conversations').select('id, created_by').eq('id', conv).maybeSingle()).data
    expect(c, 'the conversation was lost with its creator').toEqual({ id: conv, created_by: null })
  })

  it('FLAGS: a manager cannot file one as someone else, re-credit the reporter, or write a reviewer; a state change stamps the caller', async () => {
    const { conv, layer } = await makeConv('RLS fixture - flag forgery', danaId)
    const forged = await alice
      .from('vm_flags')
      .insert({ org_id: org, conversation_id: conv, layer_id: layer, reporter_user_id: danaId, reason: 'spam' })
    expect(forged.error?.code, 'alice filed a flag as dana').toBe('42501')
    const f = await svc()
      .from('vm_flags')
      .insert({ org_id: org, conversation_id: conv, layer_id: layer, reporter_user_id: danaId, reason: 'spam' })
      .select('id')
      .single()
    if (f.error) throw new Error(f.error.message)
    const flagOf = async () =>
      (await svc().from('vm_flags').select('reporter_user_id, reviewed_by, reviewed_at, state').eq('id', f.data!.id).single()).data!

    await alice.from('vm_flags').update({ reporter_user_id: aliceId, reviewed_by: danaId }).eq('id', f.data!.id)
    let now = await flagOf()
    expect(now.reporter_user_id, 'a manager re-credited the reporter').toBe(danaId)
    expect(now.reviewed_by, 'a reviewer was written with the state unchanged').toBeNull()

    const up = await alice
      .from('vm_flags')
      .update({ state: 'dismissed', reviewed_by: danaId, reviewed_at: '2001-01-01T00:00:00Z' })
      .eq('id', f.data!.id)
    expect(up.error, JSON.stringify(up.error)).toBeNull()
    now = await flagOf()
    expect(now.state, 'CONTROL: the manager can still review').toBe('dismissed')
    expect(now.reviewed_by, 'the review was credited to someone else').toBe(aliceId)
    expect(new Date(now.reviewed_at as string).getFullYear(), 'the review was backdated').toBeGreaterThan(2020)
  })

  it('LAYERS: a manager cannot write "removed by" without removing; removing stamps the caller', async () => {
    const { layer } = await makeConv('RLS fixture - tombstone stamp', danaId)
    await alice.from('vm_layers').update({ tombstoned_by: danaId }).eq('id', layer)
    let l = (await svc().from('vm_layers').select('tombstoned, tombstoned_by').eq('id', layer).single()).data
    expect(l, 'a "removed by" was forged on a live layer').toEqual({ tombstoned: false, tombstoned_by: null })
    const t = await alice.from('vm_layers').update({ tombstoned: true, tombstoned_by: danaId }).eq('id', layer)
    expect(t.error, JSON.stringify(t.error)).toBeNull()
    l = (await svc().from('vm_layers').select('tombstoned, tombstoned_by').eq('id', layer).single()).data
    expect(l, 'the removal was credited to someone else').toEqual({ tombstoned: true, tombstoned_by: aliceId })
  })

  it('RECORDED CHANGE: a role-less member cannot self-block (the conversation no longer resolves) but can still leave', async () => {
    const { conv } = await makeConv('RLS fixture - role-less self-block', danaId)
    await seat(conv, danaId, 'admin')
    await seat(conv, probeId, 'participant')
    await revokeRole(probeId)
    try {
      const b = await probe.from('vm_conversation_members').update({ status: 'banned' }).eq('conversation_id', conv).eq('user_id', probeId)
      expect(b.error, 'a role-less member self-blocked - the recorded behaviour changed').not.toBeNull()
      const st = (await svc().from('vm_conversation_members').select('status').eq('conversation_id', conv).eq('user_id', probeId).single()).data
      expect(st?.status).toBe('active')
      const leave = await probe.from('vm_conversation_members').delete().eq('conversation_id', conv).eq('user_id', probeId).select('id')
      expect(leave.error, JSON.stringify(leave.error)).toBeNull()
      expect(leave.data?.length, 'a role-less member could not leave').toBe(1)
    } finally {
      await grantRole(probeId)
    }
  })

  const makeConvWithLayerFor = (title: string) => makeConv(title, danaId)
})
