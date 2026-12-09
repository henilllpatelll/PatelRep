// D3.8 test helper (not a test): one OS process submitting the SAME signed owner decision through its OWN SQLite connection and its own OwnerDecisions instance.
//   node d38-owner-race-worker.mjs <ledger> <root> <envelope-file> <owner-key-id> <label> <go-file>
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { loadPolicy } from '../authority/contract.mjs'
import { OwnerDecisions } from '../ops/owner/decision.mjs'
import { p11Authority } from '../orchestrator/sim/release-harness.mjs'

const [, , file, root, envFile, keyId, label, go, fixedNow] = process.argv
const clock = () => Number(fixedNow) // the parent test's fixture clock
let L = null
for (let i = 0; i < 40 && !L; i += 1) { try { L = Ledger.open(file, { clock }) } catch { await new Promise((r) => setTimeout(r, 25 + i * 5)) } } // open-time busy (R-44) is not the subject of this race
if (!L) { process.stdout.write(JSON.stringify({ label, ok: false, code: 'OPEN_FAILED' })); process.exit(0) }
// P11 mode (DH3_P11=1, D3.8 remediation H): the policy was built from the DISPOSABLE P11 authority copy, so its loader and evidence verifier are that copy's
const auth = process.env.DH3_P11 === '1' ? await p11Authority() : null
const saved = JSON.parse(readFileSync(path.join(root, 'delivery-policy.json'), 'utf8')); const policy = (auth ? auth.loadPolicy : loadPolicy)(saved.bundle, saved.revision).policy
const od = new OwnerDecisions({ ledger: L, engine: null, policy, ownerKeyIds: [keyId], ...(auth ? { validate: auth.evidence.validateEvidence } : {}) }); od.install()
const env = JSON.parse(readFileSync(envFile, 'utf8'))
while (!existsSync(go)) await new Promise((r) => setTimeout(r, 2))
let r; try { r = od.submit(env, { channel: 'dashboard', actor: `proc-${label}` }) } catch (e) { r = { ok: false, code: `THROW:${String(e.message).slice(0, 60)}` } }
process.stdout.write(JSON.stringify({ label, ok: r.ok, code: r.code ?? null, applied: r.applied ?? null, duplicate: r.duplicate ?? null }))
L.close()
