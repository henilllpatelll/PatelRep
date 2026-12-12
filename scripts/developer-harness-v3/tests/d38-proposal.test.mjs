// D3.8 protected proposal P11 (owner identity): digest-pinned, LF-only, applies on a DISPOSABLE copy, and the repository's own authority is untouched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadContractFile, IDENTITIES } from '../authority/contract.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { disposableCopy, reverseD39Chain } from '../orchestrator/sim/delivery-harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'); const DIR = path.join(ROOT, 'docs/developer-harness-v3/proposals')
const manifest = JSON.parse(readFileSync(path.join(DIR, 'manifest.json'), 'utf8')); const p11 = manifest.proposals.find((p) => p.id === 'P11')

test('P11 is digest-pinned and LF-only, still RECORDED as `proposed` in the manifest (a historical label kept byte-for-byte; integration is recognized by authority digest, doc 76), and names its activation gate', () => {
  const buf = readFileSync(path.join(DIR, p11.file)); assert.equal(createHash('sha256').update(buf).digest('hex'), p11.sha256); assert.ok(!buf.includes(13)); assert.equal(p11.status, 'proposed'); assert.ok(GATES.some((g) => g.id === p11.activation_prerequisite && g.status === 'open'))
  assert.deepEqual(p11.touches.sort(), ['docs/developer-harness-v3/authority-contract.json', 'scripts/developer-harness-v3/authority/contract.mjs', 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs'])
})
// D3.9-F1 (P11 integrated; doc 76 §4). The previous test asserted that P11 changes ONLY a disposable copy and that the repository still said task_ingress. The repository is now the integrated authority, so the same facts are
// shown from the other side: (1) the HISTORICAL pre-P11 base (the D3.9 chain reversed on a copy, digest-verified) has no owner identity and task_ingress issues owner_decision; (2) P11 applied ALONE on that base makes `owner`
// an identity and the sole issuer (the proposal itself is unchanged and still applies exactly as reviewed); (3) the repository equals that outcome for the owner identity (P8v2/P9/R31r1 add nothing to the identity list).
test('P11 on the reconstructed pre-integration base (and only there): `owner` becomes an identity and the sole issuer of owner_decision; the pre-P11 base said task_ingress; the INTEGRATED repository contract names `owner`', async () => {
  const FILES = [...p11.touches, 'scripts/developer-harness-v3/lib/canonical.mjs', 'scripts/developer-harness-v3/lib/paths.mjs', 'scripts/developer-harness-v3/authority/policy-version.mjs', 'scripts/developer-harness-v3/authority/migration-facts.mjs', 'scripts/developer-harness-v3/authority/spend.mjs']
  const base = disposableCopy([], FILES, 'dh38-p11-base-'); reverseD39Chain(base) // the digest-verified pre-integration base: P11 and the rest of the chain reversed
  const b = JSON.parse(readFileSync(path.join(base, 'docs/developer-harness-v3/authority-contract.json'), 'utf8')); assert.deepEqual(b.evidence_types.owner_decision.issuers, ['task_ingress'], 'historical: task_ingress issued owner_decision before P11'); assert.ok(!Object.hasOwn(b.identities, 'owner'))
  const m0 = await import(pathToFileURL(path.join(base, 'scripts/developer-harness-v3/authority/contract.mjs')).href); assert.ok(!m0.IDENTITIES.includes('owner'), 'historical: no owner identity before P11')
  const t = disposableCopy([p11.file], FILES, 'dh38-p11-') // rebases to the pre-integration base first (P11 is in the D3.9 chain), then applies P11 ALONE
  const c = JSON.parse(readFileSync(path.join(t, 'docs/developer-harness-v3/authority-contract.json'), 'utf8')); assert.deepEqual(c.evidence_types.owner_decision.issuers, ['owner']); assert.ok(Object.hasOwn(c.identities, 'owner')); assert.ok(!Object.keys(c.actions).some((a) => /owner/.test(a)), 'P11 adds no action')
  const m = await import(pathToFileURL(path.join(t, 'scripts/developer-harness-v3/authority/contract.mjs')).href); assert.ok(m.IDENTITIES.includes('owner')); assert.equal(m.IDENTITIES.length, m0.IDENTITIES.length + 1, 'P11 adds exactly one identity to the base')
  assert.deepEqual(loadContractFile().evidence_types.owner_decision.issuers, ['owner'], 'integrated: the repository contract names the dedicated owner identity'); assert.ok(IDENTITIES.includes('owner')); assert.equal(IDENTITIES.length, m.IDENTITIES.length, 'integrated: the repository identity list equals base + P11 (no other identity was added by the chain)')
})
