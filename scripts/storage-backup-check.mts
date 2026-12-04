// The storage restore check (docs/28 B.6 "Storage restore"): given an UNPACKED
// storage backup (manifest.json + files/…, made by backup-storage-to-b2.mts),
// prove it against prod. Read-only on prod. Used by backup-restore-from-b2.mts.
//
// Passes when:
//  A. every manifest entry has its file, and its size + sha256 match;
//  B. every live prod storage.objects row that existed, unchanged, when the
//     backup was taken has its file in the backup, with prod's size and md5
//     (prod's eTag). Rows added or replaced after the backup, and backed-up
//     files deleted from prod since, are REPORTED, not failures;
//  C. 3 random backed-up files, downloaded from prod now, match the
//     restored copy's sha256 (picked among those prod has not changed since).
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import postgres from 'postgres'
import { createClient } from '@supabase/supabase-js'

type Entry = { file: string; bucket: string; name: string; size: number; sha256: string; md5: string; updatedAt: string }

export async function checkStorageBackup(opts: {
  dir: string // folder holding manifest.json and files/
  ref: string
  dbPassword: string
  serviceKey: string // to download the 3 random files from prod
}): Promise<string[]> {
  const failures: string[] = []
  const check = (ok: boolean, label: string) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
    if (!ok) failures.push(label)
  }
  const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

  const m = JSON.parse(readFileSync(resolve(opts.dir, 'manifest.json'), 'utf8')) as {
    takenAt: string; listed: number; count: number; objects: Entry[]
  }
  check(m.objects.length === m.count && m.count === m.listed,
    `manifest is complete: ${m.count} of ${m.listed} listed files backed up (taken ${m.takenAt})`)

  // A. internal integrity
  let aBad = 0
  for (const e of m.objects) {
    const p = resolve(opts.dir, e.file)
    if (!existsSync(p)) { aBad++; continue }
    const b = new Uint8Array(readFileSync(p))
    if (b.byteLength !== e.size || sha256(b) !== e.sha256) aBad++
  }
  check(aBad === 0, `A. ${m.objects.length - aBad}/${m.objects.length} restored files match the manifest (size + sha256)`)

  // B. against prod's storage.objects, now
  const sql = postgres(
    `postgresql://postgres.${opts.ref}:${encodeURIComponent(opts.dbPassword)}@aws-1-us-west-2.pooler.supabase.com:5432/postgres`,
    { ssl: 'require', max: 1 },
  )
  const rows = await sql<{ bucket_id: string; name: string; size: string | null; etag: string | null; created_at: Date; updated_at: Date }[]>`
    select bucket_id, name, metadata->>'size' as size, metadata->>'eTag' as etag, created_at, updated_at
    from storage.objects where not coalesce(is_delete_marker, false)`
  await sql.end()
  check(rows.length > 0, `prod storage.objects lists ${rows.length} file(s) now`) // vacuity control

  const taken = new Date(m.takenAt).getTime()
  const byKey = new Map(m.objects.map((e) => [`${e.bucket}/${e.name}`, e]))
  const unchanged: Entry[] = []
  let covered = 0, missing = 0, mismatch = 0, newer = 0
  for (const r of rows) {
    if (new Date(r.updated_at).getTime() > taken) { newer++; continue }
    const e = byKey.get(`${r.bucket_id}/${r.name}`)
    if (!e) { missing++; continue }
    const etagMd5 = /^"([0-9a-f]{32})"$/.exec(r.etag ?? '')?.[1]
    if ((r.size !== null && Number(r.size) !== e.size) || (etagMd5 && etagMd5 !== e.md5)) { mismatch++; continue }
    covered++
    unchanged.push(e)
  }
  const prodKeys = new Set(rows.map((r) => `${r.bucket_id}/${r.name}`))
  const goneSince = m.objects.filter((e) => !prodKeys.has(`${e.bucket}/${e.name}`)).length
  check(missing === 0 && mismatch === 0,
    `B. ${covered} prod rows older than the backup each have their file with prod's size + md5` +
      (missing ? ` — ${missing} MISSING` : '') + (mismatch ? ` — ${mismatch} DIFFER` : ''))
  console.log(`      (not failures: ${newer} prod row(s) added/replaced after the backup; ${goneSince} backed-up file(s) since deleted from prod)`)

  // C. 3 random files vs a fresh download from prod
  const storage = createClient(`https://${opts.ref}.supabase.co`, opts.serviceKey, { auth: { persistSession: false } }).storage
  const picks = [...unchanged].sort(() => Math.random() - 0.5).slice(0, 3)
  let cOk = 0
  for (const e of picks) {
    const { data, error } = await storage.from(e.bucket).download(e.name)
    // Compare with the RESTORED FILE's bytes, not the manifest's number.
    const restored = sha256(new Uint8Array(readFileSync(resolve(opts.dir, e.file))))
    if (!error && data && sha256(new Uint8Array(await data.arrayBuffer())) === restored) cOk++
  }
  check(picks.length === Math.min(3, unchanged.length) && picks.length > 0 && cOk === picks.length,
    `C. ${cOk}/${picks.length} random files downloaded from prod now match the restored sha256`)

  return failures
}
