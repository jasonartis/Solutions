// Nightly: copy EVERY uploaded file in prod Supabase Storage, pack them into
// one tar, encrypt it, and upload it to the PRIVATE Backblaze B2 bucket with
// a 30-day compliance lock (docs/12 "Backups", docs/28 F1 / B.4b rank 2).
// Runs in .github/workflows/backup-b2.yml after the database backup.
//
//   BACKBLAZE_KEY_ID=… BACKBLAZE_APP_KEY=… BACKBLAZE_BUCKET=… SUPABASE_BACKUP_SECRET_KEY=… \
//     node node_modules/tsx/dist/cli.mjs scripts/backup-storage-to-b2.mts [--dry-run]
//
// --dry-run: download, check and pack only; keeps the PLAINTEXT staging folder
// in backups/ (git-ignored) and uploads nothing. For testing on the founder's PC.
//
// Same rules as scripts/backup-to-b2.mts (the database half):
// - only ciphertext leaves the runner, only to B2; NO artifact;
// - nothing about file names or contents is printed (this job's log is
//   public) — only counts and byte totals;
// - fail loudly: any file that cannot be downloaded or does not match prod's
//   own size/checksum turns the job red (the rest is still uploaded).
//
// Why a FULL copy each night: prod Storage measured 2026-12-04 at 19 files,
// 2.28 MB. 30 locked nights is ~70 MB of B2's free 10 GB. MAX_TOTAL_BYTES
// below stops the job (loudly) long before that stops being true.
//
// Where the list comes from: storage.objects via the DB connection (the same
// .env.deploy the database backup writes). That table IS the list the restore
// drill checks against ("every storage.objects row has its file"). The file
// BYTES are not in Postgres; they come from the Storage API with a dedicated
// Supabase secret key (`github-storage-backup`, revocable on its own).
//
// Inside the tar: manifest.json + files/000001, files/000002, … Numbered
// names, not the real ones, so any OS can unpack it (some prod names hold
// characters Windows refuses) and a tar listing shows nothing. The manifest
// maps each number to its bucket + name, size, sha256 and md5.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import postgres from 'postgres'
import { createClient } from '@supabase/supabase-js'
import { Encrypter } from 'age-encryption'
import { authorize, resolveBucketId, sha1Hex, uploadLocked } from './b2.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DRY_RUN = process.argv.includes('--dry-run')
const RETENTION_DAYS = 30
// Whole tar in memory, encrypted in memory. Fine far beyond today's 2.28 MB;
// past this, switch to streaming and rethink a full copy per night (30 nights
// x 300 MB = 9 GB, B2's free tier is 10 GB).
const MAX_TOTAL_BYTES = 300 * 1024 * 1024

const failures: string[] = []
const check = (ok: boolean, label: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  if (!ok) failures.push(label)
}

// --- credentials ---------------------------------------------------------------
const env = readFileSync(resolve(root, '.env.deploy'), 'utf8')
const get = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(env)?.[1]?.trim() ?? ''
const ref = get('SUPABASE_PROJECT_REF')
const dbPassword = get('SUPABASE_DB_PASSWORD')
// On the PC (--dry-run) fall back to .env.deploy's service key; same API.
const storageKey = (process.env.SUPABASE_BACKUP_SECRET_KEY ?? '').trim() || (DRY_RUN ? get('SUPABASE_SERVICE_ROLE_KEY') : '')
const keyId = (process.env.BACKBLAZE_KEY_ID ?? '').trim()
const appKey = (process.env.BACKBLAZE_APP_KEY ?? '').trim()
const bucket = (process.env.BACKBLAZE_BUCKET ?? '').trim()
if (!ref || !dbPassword) {
  console.error('Missing SUPABASE_PROJECT_REF / SUPABASE_DB_PASSWORD in .env.deploy')
  process.exit(1)
}
if (!storageKey) {
  console.error('Missing SUPABASE_BACKUP_SECRET_KEY (GitHub secret PROD_SUPABASE_BACKUP_SECRET_KEY) — docs/12 "Backups".')
  process.exit(1)
}
if (!DRY_RUN && (!keyId || !appKey || !bucket)) {
  console.error('Missing BACKBLAZE_KEY_ID / BACKBLAZE_APP_KEY / BACKBLAZE_BUCKET')
  process.exit(1)
}

// --- the list: every live row in storage.objects ----------------------------------
const sql = postgres(
  `postgresql://postgres.${ref}:${encodeURIComponent(dbPassword)}@aws-1-us-west-2.pooler.supabase.com:5432/postgres`,
  { ssl: 'require', max: 1 },
)
const takenAt = new Date().toISOString()
const rows = await sql<{ bucket_id: string; name: string; size: string | null; etag: string | null; updated_at: Date }[]>`
  select bucket_id, name, metadata->>'size' as size, metadata->>'eTag' as etag, updated_at
  from storage.objects
  where not coalesce(is_delete_marker, false)
  order by bucket_id, name`
await sql.end()
// Vacuity guard (docs/03): an empty list would "succeed" while backing up
// nothing. Prod had 19 files on 2026-12-04; if prod ever really has none,
// change this line on purpose.
check(rows.length > 0, `storage.objects lists ${rows.length} file(s)`)
const listedBytes = rows.reduce((s, r) => s + Number(r.size ?? 0), 0)
check(listedBytes <= MAX_TOTAL_BYTES, `total ${listedBytes} bytes is under the full-copy limit (${MAX_TOTAL_BYTES})`)
if (failures.length) process.exit(1)

// --- download each file into a numbered staging folder ------------------------------
const stamp = takenAt.replace(/[:.]/g, '-').slice(0, 19)
const stageDir = resolve(root, 'backups', `storage-${stamp}`)
mkdirSync(resolve(stageDir, 'files'), { recursive: true })
const storage = createClient(`https://${ref}.supabase.co`, storageKey, { auth: { persistSession: false } }).storage

type Entry = { file: string; bucket: string; name: string; size: number; sha256: string; md5: string; updatedAt: string }
const manifest: Entry[] = []
let bad = 0
for (const [i, r] of rows.entries()) {
  const file = `files/${String(i + 1).padStart(6, '0')}`
  const { data, error } = await storage.from(r.bucket_id).download(r.name)
  if (error || !data) { bad++; continue }
  const bytes = new Uint8Array(await data.arrayBuffer())
  const md5 = createHash('md5').update(bytes).digest('hex')
  // Prod's own record of the file: metadata.size, and eTag = "<md5>" for a
  // normal (single-part) upload. A mismatch means a truncated download or a
  // file replaced mid-run; either way the copy is not trustworthy.
  const sizeOk = r.size === null || Number(r.size) === bytes.byteLength
  const etagMd5 = /^"([0-9a-f]{32})"$/.exec(r.etag ?? '')?.[1]
  const md5Ok = !etagMd5 || etagMd5 === md5
  if (!sizeOk || !md5Ok) { bad++; continue }
  writeFileSync(resolve(stageDir, file), bytes)
  manifest.push({
    file, bucket: r.bucket_id, name: r.name, size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'), md5,
    updatedAt: new Date(r.updated_at).toISOString(),
  })
}
const totalBytes = manifest.reduce((s, e) => s + e.size, 0)
check(bad === 0, `${manifest.length}/${rows.length} files downloaded, size + checksum match prod (${totalBytes} bytes)${bad ? ` — ${bad} FAILED` : ''}`)
writeFileSync(
  resolve(stageDir, 'manifest.json'),
  JSON.stringify({ project: 'prod', takenAt, listed: rows.length, count: manifest.length, totalBytes, objects: manifest }, null, 2),
)

// --- pack ------------------------------------------------------------------------
// Relative paths with cwd set: GNU tar reads "C:/…" as a remote host.
const tar = spawnSync('tar', ['-cf', 'storage.tar', 'manifest.json', 'files'], { cwd: stageDir, stdio: 'inherit' })
if (tar.status !== 0) {
  console.error('tar failed')
  process.exit(1)
}
const plain = readFileSync(resolve(stageDir, 'storage.tar'))
console.log(`Packed: ${plain.byteLength} bytes`)
if (DRY_RUN) {
  console.log(`DRY RUN: nothing uploaded. PLAINTEXT staging kept at backups/storage-${stamp}/ — delete it when done.`)
  process.exit(failures.length ? 1 : 0)
}

// --- encrypt -------------------------------------------------------------------------
const recipient = readFileSync(resolve(root, 'scripts', 'backup-recipient.txt'), 'utf8').trim()
if (!recipient.startsWith('age1')) {
  console.error('scripts/backup-recipient.txt does not hold an age public key')
  process.exit(1)
}
const encrypter = new Encrypter()
encrypter.addRecipient(recipient)
const cipher = await encrypter.encrypt(new Uint8Array(plain))
// The plaintext is no longer needed; don't leave it for later steps.
rmSync(stageDir, { recursive: true, force: true })
const isCipher = Buffer.from(cipher.subarray(0, 21)).toString() === 'age-encryption.org/v1'
check(isCipher, 'storage.tar is age ciphertext')
if (!isCipher) process.exit(1)

// --- upload, locked ---------------------------------------------------------------------
// The same write-only key as the database half; scripts/backup-to-b2.mts
// proves its limits (no read/list/delete/loosen) every night.
const auth = await authorize(keyId, appKey).catch((err) => {
  console.error(`${err.message}\nBACKBLAZE_KEY_ID is ${keyId.length} chars (expect 25), BACKBLAZE_APP_KEY is ${appKey.length} chars (expect 31).`)
  process.exit(1)
})
const bucketId = await resolveBucketId(auth, bucket)
const retainUntil = Date.now() + RETENTION_DAYS * 24 * 60 * 60 * 1000
const fileName = `storage/${stamp}/storage.tar.age`
const res = await uploadLocked(auth, bucketId, fileName, cipher, retainUntil)
check(res.contentSha1 === sha1Hex(cipher), `${fileName} uploaded (${cipher.byteLength} bytes, sha1 matches)`)
// No read-back of the lock here: this key cannot read retention (by design),
// and B2 refuses the whole upload if it cannot set the lock. The restore
// script reads the lock back with the read key.
console.log(`Locked (compliance) until ${new Date(retainUntil).toISOString()}`)

if (failures.length) {
  console.error(`\n${failures.length} check(s) FAILED — see above. docs/12 "Backups".`)
  process.exit(1)
}
console.log(`\nOK: ${fileName} — ${manifest.length} files, locked ${RETENTION_DAYS} days.`)
