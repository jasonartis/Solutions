import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import postgres from 'postgres'

// ---------------------------------------------------------------------------
// THE TWO FABLE MEDIUMS, CLOSED (docs/history/fable-review-2026-11-12.md §6, §8;
// handoff docs/history/handoff-2026-12-04-fable-mediums.md).
//
//   A. 20261204010000 — activity_rollup cardinality cap (64 distinct actions per
//      person per org and module; an action they already have always records).
//   B. 20261204020000 — module_roles_guard_hierarchy step (3): a non-org-admin
//      module admin may only give a position to an ACTIVE org member.
//
// Plus the founder's hard requirement for B (2026-12-04): pre-invites keep
// working — an org invite carrying a module role is granted at ACCEPT.
//
// Builds its OWN org and accounts and never signs in as a seeded user (CI runs
// e2e straight after the db suite on the same database). Every write a user
// makes goes through PostgREST as that user, with no `.select()` chained, so no
// return=representation false negative on tables without a self-read arm.
// ---------------------------------------------------------------------------

const url = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321'
const anonKey = process.env.SUPABASE_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
const ownerDbUrl = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

const PASSWORD = 'fable-mediums-pass-1'
const RUN = Math.random().toString(36).slice(2, 8)
const addr = (n: string) => `fm-${RUN}-${n}@example.com`
const VM = 'visual-messaging'

const sql = postgres(ownerDbUrl, { prepare: false, max: 2 })
const created: string[] = []

function admin(): SupabaseClient {
  if (!serviceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required for this suite')
  return createClient(url, serviceKey, { auth: { persistSession: false } })
}

async function newUser(email: string): Promise<string> {
  const { data, error } = await admin().auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (error) throw new Error(`createUser ${email}: ${error.message}`)
  created.push(data.user.id)
  return data.user.id
}

async function signIn(email: string): Promise<SupabaseClient> {
  const client = createClient(url, anonKey, { auth: { persistSession: false } })
  const { error } = await client.auth.signInWithPassword({ email, password: PASSWORD })
  if (error) throw new Error(`Sign-in failed for ${email}: ${error.message}`)
  return client
}

// Every module, with a staff role (rank >= 2, granted by the owner connection)
// and a lower role that staff role may grant. Synagogue has no staff word of its
// own above rank 1, so it uses the generic ladder's `coordinator` (rank 3).
const MODULES: { key: string; staff: string; grants: string }[] = [
  { key: 'classroom', staff: 'professor', grants: 'ga' },
  { key: 'nail-salon', staff: 'admin', grants: 'worker' },
  { key: 'matchmaking', staff: 'admin', grants: 'matchmaker' },
  { key: 'speed-dating', staff: 'admin', grants: 'host' },
  { key: 'synagogue-schedules', staff: 'coordinator', grants: 'maker' },
  { key: VM, staff: 'admin', grants: 'moderator' },
]

const seat = (orgId: string, userId: string, role: string, status = 'active') =>
  sql`insert into org_members (org_id, user_id, role, status) values (${orgId}, ${userId}, ${role}, ${status})`
const grantRaw = (orgId: string, userId: string, moduleKey: string, role: string) =>
  sql`insert into module_roles (org_id, user_id, module_key, role) values (${orgId}, ${userId}, ${moduleKey}, ${role})`
const roleCount = async (orgId: string, userId: string, moduleKey: string, role: string) =>
  (await sql<{ n: number }[]>`select count(*)::int as n from module_roles
     where org_id = ${orgId} and user_id = ${userId} and module_key = ${moduleKey} and role = ${role}`)[0]!.n
const rollupCount = async (orgId: string, userId: string, moduleKey: string) =>
  (await sql<{ n: number }[]>`select count(*)::int as n from activity_rollup
     where org_id = ${orgId} and user_id = ${userId} and module_key = ${moduleKey}`)[0]!.n
const eventCount = async (orgId: string, userId: string) =>
  (await sql<{ n: number }[]>`select count(*)::int as n from activity_events
     where org_id = ${orgId} and user_id = ${userId}`)[0]!.n

// Actors in org P (all six modules enabled):
//   O     owner
//   STAFF one plain org member per module, holding that module's staff role
//   M     an active plain member (the control grantee)
//   PEND  a PENDING (invited, not accepted) member
//   OUT   an account with no seat in P at all
//   A, B  plain members used by the activity tests
let P = ''
let O = '', M = '', PEND = '', OUT = '', A = '', B = ''
const STAFF: Record<string, string> = {}
const asStaff: Record<string, SupabaseClient> = {}
let asO: SupabaseClient, asA: SupabaseClient, asB: SupabaseClient

beforeAll(async () => {
  ;[O, M, PEND, OUT, A, B] = await Promise.all([
    newUser(addr('owner')),
    newUser(addr('member')),
    newUser(addr('pending')),
    newUser(addr('outsider')),
    newUser(addr('act-a')),
    newUser(addr('act-b')),
  ])
  for (const m of MODULES) STAFF[m.key] = await newUser(addr(`staff-${m.key}`))

  const [o] = await sql<{ id: string }[]>`
    insert into orgs (name, slug) values ('FM', ${`fm-${RUN}-p`}) returning id`
  P = o!.id
  for (const m of MODULES) await sql`insert into org_modules (org_id, module_key) values (${P}, ${m.key})`
  await seat(P, O, 'owner')
  for (const u of [M, A, B]) await seat(P, u, 'member')
  await seat(P, PEND, 'member', 'pending')
  for (const m of MODULES) {
    await seat(P, STAFF[m.key]!, 'member')
    await grantRaw(P, STAFF[m.key]!, m.key, m.staff)
  }

  asO = await signIn(addr('owner'))
  asA = await signIn(addr('act-a'))
  asB = await signIn(addr('act-b'))
  for (const m of MODULES) asStaff[m.key] = await signIn(addr(`staff-${m.key}`))
})

afterAll(async () => {
  // try/finally so a failed org delete cannot leave accounts behind (they would
  // skew the e2e engagement counts that run next on this database).
  try {
    await sql`delete from orgs where slug like ${`fm-${RUN}-%`}`
    await sql`delete from pending_invites where email like ${`fm-${RUN}-%`}`
  } finally {
    for (const id of created) {
      const { error } = await admin().auth.admin.deleteUser(id)
      if (error) console.error(`cleanup: deleteUser ${id} failed: ${error.message}`)
    }
    await sql.end()
  }
})

// ===========================================================================
// B. module_roles: the grantee must be an ACTIVE org member (20261204020000)
// ===========================================================================
describe('Fix B — a non-org-admin module admin can only seat ACTIVE org members (20261204020000)', () => {
  it('the staff actors really are NOT org admins (otherwise every refusal below is vacuous)', async () => {
    for (const m of MODULES) {
      const { data, error } = await asStaff[m.key]!.rpc('is_org_admin', { check_org_id: P })
      expect(error).toBeNull()
      expect(data, m.key).toBe(false)
    }
  })

  for (const m of MODULES) {
    describe(m.key, () => {
      it(`control: ${m.staff} gives ${m.grants} to an ACTIVE member -> granted`, async () => {
        const { error } = await asStaff[m.key]!.from('module_roles').insert({ org_id: P, user_id: M, module_key: m.key, role: m.grants })
        expect(error).toBeNull()
        expect(await roleCount(P, M, m.key, m.grants)).toBe(1)
      })

      it(`${m.staff} gives ${m.grants} to someone with NO seat in the org -> refused, no row`, async () => {
        const { error } = await asStaff[m.key]!.from('module_roles').insert({ org_id: P, user_id: OUT, module_key: m.key, role: m.grants })
        expect(error?.message).toMatch(/active member of this organization/)
        expect(await roleCount(P, OUT, m.key, m.grants)).toBe(0)
      })

      it(`${m.staff} gives ${m.grants} to a PENDING (not yet accepted) member -> refused, no row`, async () => {
        const { error } = await asStaff[m.key]!.from('module_roles').insert({ org_id: P, user_id: PEND, module_key: m.key, role: m.grants })
        expect(error?.message).toMatch(/active member of this organization/)
        expect(await roleCount(P, PEND, m.key, m.grants)).toBe(0)
      })
    })
  }

  it('a caller with NO authority gets the authority refusal, not the membership one (no membership oracle)', async () => {
    // Plain member A holds no module role at all. The refusal must read the
    // SAME for an outsider and for an active member, or it is an oracle.
    const { error } = await asA.from('module_roles').insert({ org_id: P, user_id: OUT, module_key: VM, role: 'moderator' })
    const ctl = await asA.from('module_roles').insert({ org_id: P, user_id: M, module_key: VM, role: 'moderator' })
    expect(error?.message).toMatch(/do not have authority|row-level security/)
    expect(error?.message).not.toMatch(/active member/)
    expect(ctl.error?.message, 'the refusal differs between an outsider and a member').toBe(error?.message)
  })

  it('UPDATE of an existing DORMANT grant (grantee not an active member) by module staff -> refused; DELETE still works', async () => {
    await grantRaw(P, OUT, VM, 'moderator') // a dormant row, as could exist from before this fix
    expect(await roleCount(P, OUT, VM, 'moderator')).toBe(1)

    // CONTROL: the vm admin can SEE the row, so a silent 0-row update cannot
    // pass this test — the refusal below must come from the guard.
    const vis = await asStaff[VM]!.from('module_roles').select('id').eq('org_id', P).eq('user_id', OUT).eq('module_key', VM)
    expect(vis.data?.length, 'CONTROL: the vm admin cannot see the dormant row').toBe(1)

    const upd = await asStaff[VM]!.from('module_roles').update({ role: 'moderator' })
      .eq('org_id', P).eq('user_id', OUT).eq('module_key', VM)
    expect(upd.error?.message).toMatch(/active member of this organization/)
    expect(await roleCount(P, OUT, VM, 'moderator')).toBe(1)

    const del = await asStaff[VM]!.from('module_roles').delete()
      .eq('org_id', P).eq('user_id', OUT).eq('module_key', VM).eq('role', 'moderator')
    expect(del.error).toBeNull()
    expect(await roleCount(P, OUT, VM, 'moderator'), 'the vm admin could not remove the dormant grant').toBe(0)
  })
})

// ===========================================================================
// B, founder hard requirement: pre-invites still grant at ACCEPT
// ===========================================================================
describe('Fix B keeps pre-invites working: an org invite carrying a module role is granted at accept', () => {
  const issueOrg = (c: SupabaseClient, email: string, moduleRole: string) =>
    c.rpc('pending_invite_issue_org', {
      check_org_id: P, target_email: email, invited_role: 'member',
      with_module_key: VM, with_module_role: moduleRole,
    })
  const orgSeat = async (userId: string) =>
    (await sql<{ status: string }[]>`select status from org_members where org_id = ${P} and user_id = ${userId}`)[0]?.status ?? null

  it('(a) an address with NO account: invite + role -> sign up -> pending seat, no role yet -> accept -> role granted', async () => {
    const email = addr('pre-noaccount')
    expect((await issueOrg(asO, email, 'moderator')).data).toBe('invited')

    const uid = await newUser(email) // signing up with the invited address
    const asNew = await signIn(email)
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await orgSeat(uid)).toBe('pending')
    expect(await roleCount(P, uid, VM, 'moderator')).toBe(0)

    expect((await asNew.rpc('org_accept_invite', { check_org_id: P })).error).toBeNull()
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await orgSeat(uid)).toBe('active')
    expect(await roleCount(P, uid, VM, 'moderator')).toBe(1)
  })

  it('(b) an EXISTING account not in the org: same -> granted at accept, not before', async () => {
    const email = addr('pre-existing')
    const uid = await newUser(email)
    expect((await issueOrg(asO, email, 'moderator')).data).toBe('invited')

    const asNew = await signIn(email)
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await orgSeat(uid)).toBe('pending')
    expect(await roleCount(P, uid, VM, 'moderator')).toBe(0)

    await asNew.rpc('org_accept_invite', { check_org_id: P })
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await roleCount(P, uid, VM, 'moderator')).toBe(1)
  })

  it('(c) a chat pre-invite is held until the person is an org member WITH the vm role, then the chat seat is created', async () => {
    // Chat maker K: plain member with vm 'member', admin of conversation C.
    const K = await newUser(addr('chat-maker'))
    await seat(P, K, 'member')
    await grantRaw(P, K, VM, 'member')
    const [c] = await sql<{ id: string }[]>`
      insert into vm_conversations (org_id, title, created_by) values (${P}, 'FM chat', ${K}) returning id`
    await sql`insert into vm_conversation_members (org_id, conversation_id, user_id, role, status)
              values (${P}, ${c!.id}, ${K}, 'admin', 'active')`
    const asK = await signIn(addr('chat-maker'))

    const email = addr('pre-chat')
    const uid = await newUser(email)
    expect((await asK.rpc('pending_invite_issue_vm', { check_conversation_id: c!.id, target_email: email })).data).toBe('invited')
    const asNew = await signIn(email)
    const chatSeat = async () =>
      (await sql`select 1 from vm_conversation_members where conversation_id = ${c!.id} and user_id = ${uid}`).length

    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await chatSeat()).toBe(0) // not an org member: held

    // Org invite WITH the vm member role, accepted.
    expect((await issueOrg(asO, email, 'member')).data).toBe('invited')
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await chatSeat()).toBe(0) // seat only pending: still held
    await asNew.rpc('org_accept_invite', { check_org_id: P })
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await roleCount(P, uid, VM, 'member')).toBe(1)
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull() // same run order may need one more pass
    expect(await chatSeat()).toBe(1)
  })

  it('(d) the inviter loses authority before accept -> the role is NOT granted (unchanged behaviour)', async () => {
    const D = await newUser(addr('demoted-admin'))
    await seat(P, D, 'admin')
    const asD = await signIn(addr('demoted-admin'))

    const email = addr('pre-demoted')
    const uid = await newUser(email)
    expect((await issueOrg(asD, email, 'moderator')).data).toBe('invited')
    const asNew = await signIn(email)
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await orgSeat(uid)).toBe('pending')

    // Accept FIRST (org_accept_invite itself refuses an invite whose inviter
    // has lost authority, which would never reach the role step), then the
    // inviter is demoted, then the claim that would apply the held role runs.
    expect((await asNew.rpc('org_accept_invite', { check_org_id: P })).error).toBeNull()
    expect(await orgSeat(uid)).toBe('active')
    // CONTROL: the role really is held, waiting for the next claim.
    const heldRow = await sql<{ role: string }[]>`select role from pending_invites where email = ${email} and kind = 'module_role'`
    expect(heldRow[0]?.role, 'no held module-role invite — the test below would be vacuous').toBe('moderator')
    await sql`update org_members set role = 'member' where org_id = ${P} and user_id = ${D}`
    expect((await asNew.rpc('pending_invites_claim_mine')).error).toBeNull()
    expect(await roleCount(P, uid, VM, 'moderator')).toBe(0)
    // Control: the held role row was consumed as dead, not left waiting.
    expect((await sql`select 1 from pending_invites where email = ${email}`).length).toBe(0)
  })
})

// ===========================================================================
// A. activity_rollup cardinality cap (20261204010000)
// ===========================================================================
describe('Fix A — at most 64 distinct actions per person per org and module (20261204010000)', () => {
  const ev = (action: string, moduleKey = 'classroom') => ({ org_id: P, module_key: moduleKey, action })
  const actions = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}.a${i}`)

  it('control: a normal member records ordinary actions', async () => {
    const { error } = await asA.from('activity_events').insert([ev('course.viewed'), ev('submission.created')])
    expect(error).toBeNull()
    expect(await rollupCount(P, A, 'classroom')).toBe(2)
  })

  it('up to 64 distinct actions are accepted (62 more in one request)', async () => {
    const { error } = await asA.from('activity_events').insert(actions('fill', 62).map((a) => ev(a)))
    expect(error).toBeNull()
    expect(await rollupCount(P, A, 'classroom')).toBe(64)
  })

  it('the 65th NEW action is refused and nothing is added', async () => {
    const before = await eventCount(P, A)
    const { error } = await asA.from('activity_events').insert(ev('extra.one'))
    expect(error?.message).toMatch(/too many distinct actions/)
    expect(await rollupCount(P, A, 'classroom')).toBe(64)
    expect(await eventCount(P, A)).toBe(before)
  })

  it('an action the person ALREADY has still records at the cap, and is counted', async () => {
    const [r0] = await sql<{ n: number }[]>`select observed_actions::int as n from activity_rollup
      where org_id = ${P} and user_id = ${A} and module_key = 'classroom' and action = 'course.viewed'`
    const { error } = await asA.from('activity_events').insert(ev('course.viewed'))
    expect(error).toBeNull()
    const [r1] = await sql<{ n: number }[]>`select observed_actions::int as n from activity_rollup
      where org_id = ${P} and user_id = ${A} and module_key = 'classroom' and action = 'course.viewed'`
    expect(r1!.n).toBe(r0!.n + 1)
  })

  it('the cap is per module: the same person can still record a new action in another module', async () => {
    const { error } = await asA.from('activity_events').insert(ev('booking.created', 'nail-salon'))
    expect(error).toBeNull()
    expect(await rollupCount(P, A, 'nail-salon')).toBe(1)
  })

  it('THE ATTACK: 500 distinct actions in ONE request -> refused whole; zero events and zero rollup rows', async () => {
    expect(await rollupCount(P, B, 'classroom')).toBe(0)
    const { error } = await asB.from('activity_events').insert(actions('flood', 500).map((a) => ev(a)))
    expect(error?.message).toMatch(/too many distinct actions/)
    expect(await rollupCount(P, B, 'classroom')).toBe(0)
    expect(await eventCount(P, B)).toBe(0)
    // Control that B is not simply unable to write: one ordinary action lands.
    const ok = await asB.from('activity_events').insert(ev('course.viewed'))
    expect(ok.error).toBeNull()
    expect(await rollupCount(P, B, 'classroom')).toBe(1)
  })
})

// ===========================================================================
// Option A (founder 2026-12-04): leaving an org removes your module roles in it
// (20261204030000)
// ===========================================================================
describe('Option A — leaving or being removed from an org removes that person\'s module roles there (20261204030000)', () => {
  it('removed by the owner -> their module roles in that org are gone; another org is untouched', async () => {
    const R = await newUser(addr('removed'))
    await seat(P, R, 'member')
    await grantRaw(P, R, VM, 'moderator')
    // Control: a role in a DIFFERENT org survives.
    const [q] = await sql<{ id: string }[]>`insert into orgs (name, slug) values ('FMQ', ${`fm-${RUN}-q`}) returning id`
    await sql`insert into org_modules (org_id, module_key) values (${q!.id}, ${VM})`
    await seat(q!.id, O, 'owner')
    await seat(q!.id, R, 'member')
    await grantRaw(q!.id, R, VM, 'moderator')
    expect(await roleCount(P, R, VM, 'moderator')).toBe(1)

    const { error } = await asO.from('org_members').delete().eq('org_id', P).eq('user_id', R)
    expect(error).toBeNull()
    expect(await roleCount(P, R, VM, 'moderator')).toBe(0)
    expect(await roleCount(q!.id, R, VM, 'moderator')).toBe(1)
  })

  it('a person LEAVING by themselves (not an admin, holds a role) can still leave, and their roles go', async () => {
    const L = await newUser(addr('leaver'))
    await seat(P, L, 'member')
    await grantRaw(P, L, VM, 'moderator')
    const asL = await signIn(addr('leaver'))
    const { error } = await asL.from('org_members').delete().eq('org_id', P).eq('user_id', L)
    expect(error).toBeNull()
    expect((await sql`select 1 from org_members where org_id = ${P} and user_id = ${L}`).length).toBe(0)
    expect(await roleCount(P, L, VM, 'moderator')).toBe(0)
  })

  it('the caller identity is restored after the trigger (auth.uid() unchanged later in the same transaction)', async () => {
    const L2 = await newUser(addr('leaver2'))
    await seat(P, L2, 'member')
    await grantRaw(P, L2, VM, 'moderator')
    const after = await sql.begin(async (tx) => {
      await tx.unsafe(`set local role authenticated; select set_config('request.jwt.claims', '${JSON.stringify({ sub: L2, role: 'authenticated' })}', true)`)
      await tx`delete from org_members where org_id = ${P} and user_id = ${L2}`
      const [r] = await tx<{ uid: string | null }[]>`select auth.uid()::text as uid`
      return r!.uid
    })
    expect(after).toBe(L2)
    expect(await roleCount(P, L2, VM, 'moderator')).toBe(0)
  })

  it('THE SCENARIO: removed, then re-invited WITHOUT a role and accepted -> no old role comes back', async () => {
    const email = addr('comeback')
    const Bb = await newUser(email)
    await seat(P, Bb, 'member')
    await grantRaw(P, Bb, VM, 'moderator')
    await asO.from('org_members').delete().eq('org_id', P).eq('user_id', Bb)

    const { data } = await asO.rpc('pending_invite_issue_org', { check_org_id: P, target_email: email, invited_role: 'member' })
    expect(data).toBe('invited')
    const asBb = await signIn(email)
    expect((await asBb.rpc('pending_invites_claim_mine')).error).toBeNull()
    await asBb.rpc('org_accept_invite', { check_org_id: P })
    expect((await sql<{ status: string }[]>`select status from org_members where org_id = ${P} and user_id = ${Bb}`)[0]?.status).toBe('active')
    expect(await roleCount(P, Bb, VM, 'moderator')).toBe(0)
  })
})
