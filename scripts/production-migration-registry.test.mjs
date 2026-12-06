// Phase 0.2 Phase E (PR-A): the production migration authorization registry schema (the exact contract PR-C must populate)
// and the canonical history / file fingerprints. Pure: no git, database or network.
import assert from 'node:assert/strict'
import test from 'node:test'

import { assertMigrationBlob, filesFingerprint, historyFingerprint, sha256Hex, validateAuthorizationRegistry } from './production-migration-authorization.mjs'

const REMOTE = [{ version: '001', name: 'a' }, { version: '002', name: 'b' }]
const registry = (entries) => JSON.stringify({ schema_version: 1, environment: 'production', description: 'test', entries })
const refuses = (fn, pattern) => assert.throws(fn, (error) => { assert.match(error.message, pattern); return true })
const SQL_C = 'create table c (id int);\n'
const ENTRY = {
  id: 'prod-003-r1', repository: 'henilllpatelll/PatelRep', release_sha: 'a'.repeat(40), release_tree_sha: 'b'.repeat(40), pr_number: 42,
  control_plane_sha: 'c'.repeat(40), base_history_fingerprint: historyFingerprint(REMOTE), files: [{ filename: '003_c.sql', sha256: 'd'.repeat(64) }],
  approved_at: '2026-12-03T00:00:00Z', expires_at: '2026-12-08T00:00:00Z', revoked_at: null, review_document: 'docs/production-reviews/prod-003-r1.md',
}

test('the registry schema is exact and fails closed', () => {
  const good = ENTRY
  validateAuthorizationRegistry(JSON.parse(registry([good])))
  for (const [patch, pattern] of [
    [{ extra: 1 }, /exactly the keys/], [{ id: 'X' }, /entry id/], [{ release_sha: 'abc' }, /release_sha must be a full 40-hex/],
    [{ base_history_fingerprint: 'x' }, /base_history_fingerprint/], [{ expires_at: '2026-12-10T00:00:01Z' }, /at most 7 days/],
    [{ expires_at: good.approved_at }, /must be positive/], [{ revoked_at: '2026-12-02T00:00:00Z' }, /revoked_at precedes/],
    [{ review_document: 'docs/production-reviews/../x.md' }, /review_document/], [{ review_document: 'README.md' }, /review_document/],
    [{ files: [] }, /at least one file/], [{ files: [{ filename: '003_c.sql', sha256: 'A'.repeat(64) }] }, /lowercase SHA-256/],
    [{ files: [{ filename: '003_c.sql', sha256: 'a'.repeat(64), extra: 1 }] }, /malformed file record/], [{ pr_number: '42' }, /pr_number/],
    [{ approved_at: '2026-12-03' }, /approved_at must be an ISO-8601/],
  ]) refuses(() => validateAuthorizationRegistry(JSON.parse(registry([{ ...good, ...patch }]))), pattern)
  refuses(() => validateAuthorizationRegistry(JSON.parse(registry([good, good]))), /invalid or duplicated/)
  refuses(() => validateAuthorizationRegistry({ schema_version: 1, environment: 'staging', description: '', entries: [] }), /malformed/)
  refuses(() => validateAuthorizationRegistry({ schema_version: 1, environment: 'production', description: '', entries: [], fallback: true }), /malformed/)
})

test('history fingerprints are canonical (row order independent, names included, duplicates refused); file order is identity', () => {
  assert.equal(historyFingerprint(REMOTE), historyFingerprint([...REMOTE].reverse()))
  assert.notEqual(historyFingerprint(REMOTE), historyFingerprint([REMOTE[0], { ...REMOTE[1], name: 'x' }]))
  assert.notEqual(historyFingerprint(REMOTE), historyFingerprint([...REMOTE, { version: '20260517181733', name: 'p' }]))
  refuses(() => historyFingerprint([...REMOTE, REMOTE[0]]), /duplicate version/)
  refuses(() => historyFingerprint([{ version: 'x', name: '' }]), /malformed version/)
  assert.notEqual(filesFingerprint([{ filename: 'a', sha256: '1' }, { filename: 'b', sha256: '2' }]), filesFingerprint([{ filename: 'b', sha256: '2' }, { filename: 'a', sha256: '1' }]))
})

test('REFUSE: the digest contract (CR, BOM, invalid UTF-8, empty, malformed name)', () => {
  // Line endings are never normalized: a CR is allowed and is part of the raw-byte digest.
  assert.equal(assertMigrationBlob('003_c.sql', Buffer.from('select 1;\r\n')), sha256Hex(Buffer.from('select 1;\r\n')))
  assert.notEqual(assertMigrationBlob('003_c.sql', Buffer.from('select 1;\r\n')), sha256Hex(Buffer.from('select 1;\n')))
  refuses(() => assertMigrationBlob('003_c.sql', Buffer.from([0xef, 0xbb, 0xbf, 0x73])), /byte-order mark/)
  refuses(() => assertMigrationBlob('003_c.sql', Buffer.from([0xc3, 0x28])), /not valid UTF-8/)
  refuses(() => assertMigrationBlob('003_c.sql', Buffer.alloc(0)), /is empty/)
  refuses(() => assertMigrationBlob('not-a-migration.sql', Buffer.from('x')), /not a migration filename/)
  assert.equal(assertMigrationBlob('003_c.sql', Buffer.from(SQL_C)), sha256Hex(Buffer.from(SQL_C)))
})
