// D3.8 protected proposal P11 (owner identity): digest-pinned, LF-only, applies on a DISPOSABLE copy, and the repository's own authority is untouched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadContractFile, IDENTITIES } from '../authority/contract.mjs'
import { GATES } from '../orchestrator/activation-gates.mjs'
import { disposableCopy } from '../orchestrator/sim/delivery-harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'); const DIR = path.join(ROOT, 'docs/developer-harness-v3/proposals')
const manifest = JSON.parse(readFileSync(path.join(DIR, 'manifest.json'), 'utf8')); const p11 = manifest.proposals.find((p) => p.id === 'P11')

test('P11 is digest-pinned and LF-only, proposed (not integrated), and names its activation gate', () => {
  const buf = readFileSync(path.join(DIR, p11.file)); assert.equal(createHash('sha256').update(buf).digest('hex'), p11.sha256); assert.ok(!buf.includes(13)); assert.equal(p11.status, 'proposed'); assert.ok(GATES.some((g) => g.id === p11.activation_prerequisite && g.status === 'open'))
  assert.deepEqual(p11.touches.sort(), ['docs/developer-harness-v3/authority-contract.json', 'scripts/developer-harness-v3/authority/contract.mjs', 'scripts/developer-harness-v3/orchestrator/issuer/key-custody.mjs'])
})
test('P11 applies on a disposable copy only: `owner` becomes an identity and the sole issuer of owner_decision; the REPOSITORY contract is unchanged (task_ingress still issues it until the owner integrates P11)', async () => {
  const t = disposableCopy([p11.file], [...p11.touches, 'scripts/developer-harness-v3/lib/canonical.mjs', 'scripts/developer-harness-v3/lib/paths.mjs', 'scripts/developer-harness-v3/authority/policy-version.mjs', 'scripts/developer-harness-v3/authority/migration-facts.mjs', 'scripts/developer-harness-v3/authority/spend.mjs'], 'dh38-p11-')
  const c = JSON.parse(readFileSync(path.join(t, 'docs/developer-harness-v3/authority-contract.json'), 'utf8')); assert.deepEqual(c.evidence_types.owner_decision.issuers, ['owner']); assert.ok(Object.hasOwn(c.identities, 'owner')); assert.ok(!Object.keys(c.actions).some((a) => /owner/.test(a)), 'P11 adds no action')
  const m = await import(pathToFileURL(path.join(t, 'scripts/developer-harness-v3/authority/contract.mjs')).href); assert.ok(m.IDENTITIES.includes('owner')); assert.equal(m.IDENTITIES.length, IDENTITIES.length + 1)
  assert.deepEqual(loadContractFile().evidence_types.owner_decision.issuers, ['task_ingress']); assert.ok(!IDENTITIES.includes('owner'))
})
