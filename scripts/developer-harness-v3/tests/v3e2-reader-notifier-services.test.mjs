// V3 activation WP-E2 — the notifier service, the reader-side assembly and the inert END TO END of the account services: controller-side IPC client (WP-E1) -> loopback account service -> the account's
// handler (GitHub client / Telegram carrier) with an injected fetch -> the answer the controller side accepts (remote-state, confirmResponse, live-schemas). Hermetic: loopback named pipes / unix sockets,
// fixture verifiers, runtime-generated keys in temp directories, synthetic ids and tokens. No network, account, App, bot or credential exists anywhere in this file.
import { OPEN } from './support/open-admission.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { staticNotice } from '../orchestrator/live/escalation.mjs'
import { validateResponse } from '../orchestrator/live/live-schemas.mjs'
import { createRemoteStateReader } from '../orchestrator/live/remote-state.mjs'
import { confirmResponse } from '../orchestrator/delivery/effect-subjects.mjs'
import { createReaderGitFacts } from '../orchestrator/reader/reader-facts.mjs'
import { CheckpointStore, accountKeyHandle } from '../orchestrator/issuer/checkpoint-signer.mjs'
import { createIpcClient } from '../transports/ipc-client.mjs'
import { createAccountService } from '../transports/account-service.mjs'
import { createPortTransport } from '../transports/account-port-transport.mjs'
import { createGitHubClient } from '../transports/github/github-client.mjs'
import { ROLE_TOKEN_PERMISSIONS } from '../transports/github/app-token.mjs'
import { brokerHandlersOfAnyMilestone } from '../transports/github/broker-handlers.mjs'
import { approvalWorld } from './support/approval-fixture.mjs'
import { createNotifierHandlers, isStaticNotice } from '../transports/notifier/telegram-notifier.mjs'
import { assembleReader } from '../transports/reader/reader-assembly.mjs'
import { liveAuthorityFromPolicy } from '../orchestrator/live/policy-authority.mjs'
import { RevocationWitness, policyBoundWitnessRead } from '../orchestrator/restore/witness.mjs'
import { makeKeys } from './helpers.mjs'
import { makeSignedPolicy } from './support/signed-policy.mjs'

const REPO = 'acme/widgets'
const SHA = (c) => c.repeat(40)
const GH_TOKEN = `ghs_77_${'R'.repeat(48)}.${'R'.repeat(280)}.${'R'.repeat(170)}`
const BOT = `123456789:${'B'.repeat(35)}`
const OK = Object.freeze({ verify: async () => ({ ok: true }) })
const sid = (n) => `S-1-5-21-1111111111-2222222222-3333333333-${1000 + n}`
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p))
const endpoint = () => (process.platform === 'win32' ? `\\\\.\\pipe\\dh3-e2-test-${randomBytes(8).toString('hex')}` : path.join(tmp('dh3e2-'), 's.sock'))
const reply = (status, json = undefined, headers = {}) => new Response(json === undefined || status === 204 || (status >= 300 && status < 400) ? null : JSON.stringify(json), { status, headers: { 'content-type': 'application/json', ...headers } })
const rejectsCode = async (p, code, extra = {}) => { await assert.rejects(p, (e) => { assert.equal(e.code, code); for (const [k, v] of Object.entries(extra)) assert.equal(e[k], v, k); assert.ok(!String(e.message).includes(BOT) && !String(e.message).includes(GH_TOKEN), 'no secret in an error'); return true }) }
const notice = (o = {}) => staticNotice({ kind: 'owner_block', task_id: 'task-1', payload: { code: 'RELEASE.REFUSED', codes: ['X.Y'] }, outbox_id: 7, ...o })

function telegram({ chat = 4242, status = 200, retryAfter = null } = {}) {
  const calls = []
  return { calls, fetchImpl: async (url, o) => { calls.push({ url, body: JSON.parse(o.body), redirect: o.redirect, method: o.method }); if (retryAfter !== null) return reply(429, { ok: false, parameters: { retry_after: retryAfter } }); return reply(status, { ok: status === 200, result: { message_id: 11, chat: { id: chat } } }) } }
}
const botFile = (value = BOT) => { const f = path.join(tmp('dh3e2-bot-'), 'bot.token'); writeFileSync(f, value); return f }

test('notifier: ONLY the controller\'s static notice (re-derived byte for byte), to the ONE configured owner chat, plain text, delivered only when Telegram confirms that chat; the bot token never leaves', async () => {
  const tg = telegram(); const h = createNotifierHandlers({ botTokenFile: botFile(), chatId: 4242, fetchImpl: tg.fetchImpl }).owner_notifier
  assert.equal(isStaticNotice(notice()), true); assert.equal(isStaticNotice(staticNotice({ kind: 'owner_block' }, { live: false })), false, 'a simulated notice is never carried live')
  const r = await h.send_notice({ text: notice(), dedupe_key: 'ev-7' }, {}); assert.deepEqual(r, { status: 200, body: { delivered: true } })
  assert.equal(validateResponse('owner_notifier', 'send_notice', r).ok, true, 'the controller-side schema accepts it')
  const sent = tg.calls[0]; assert.equal(sent.method, 'POST'); assert.equal(sent.redirect, 'error'); assert.ok(sent.url.startsWith('https://api.telegram.org/bot') && sent.url.endsWith('/sendMessage'))
  assert.deepEqual(Object.keys(sent.body).sort(), ['chat_id', 'link_preview_options', 'text']); assert.equal(sent.body.chat_id, 4242); assert.equal(sent.body.parse_mode, undefined, 'plain text: no markdown / HTML parse mode')
  await h.send_notice({ text: notice(), dedupe_key: 'ev-7' }, {}); assert.equal(tg.calls.length, 1, 'a delivered dedupe key is not sent twice')
  for (const [name, a, code] of [
    ['a link appended', { text: `${notice()}\nhttps://evil.example/approve`, dedupe_key: null }, 'NOTIFIER.NOTICE_NOT_STATIC'], ['free text', { text: 'please merge now', dedupe_key: null }, 'NOTIFIER.NOTICE_NOT_STATIC'],
    ['a simulated notice', { text: staticNotice({ kind: 'owner_block', task_id: 't' }, { live: false }), dedupe_key: null }, 'NOTIFIER.NOTICE_NOT_STATIC'], ['a reordered notice', { text: notice().split('\n').reverse().join('\n'), dedupe_key: null }, 'NOTIFIER.NOTICE_NOT_STATIC'],
    ['a chat id in the request', { text: notice(), dedupe_key: null, chat_id: 1 }, 'NOTIFIER.ARGS_REFUSED'], ['a bad dedupe key', { text: notice(), dedupe_key: 'a b' }, 'NOTIFIER.ARGS_REFUSED'],
  ]) await rejectsCode(h.send_notice(a, {}), code, { certain: true })
  assert.equal(tg.calls.length, 1, 'nothing refused was sent')
  assert.deepEqual(await createNotifierHandlers({ botTokenFile: botFile(), chatId: 4242, fetchImpl: telegram({ chat: 999 }).fetchImpl }).owner_notifier.send_notice({ text: notice(), dedupe_key: null }, {}), { status: 200, body: { delivered: false } }, 'another chat is not the owner')
  assert.deepEqual(await createNotifierHandlers({ botTokenFile: botFile(), chatId: 4242, fetchImpl: telegram({ status: 400 }).fetchImpl }).owner_notifier.send_notice({ text: notice(), dedupe_key: null }, {}), { status: 200, body: { delivered: false } })
  await rejectsCode(createNotifierHandlers({ botTokenFile: botFile(), chatId: 4242, fetchImpl: telegram({ retryAfter: 9 }).fetchImpl }).owner_notifier.send_notice({ text: notice(), dedupe_key: null }, {}), 'NOTIFIER.RATE_LIMITED', { certain: true })
  await rejectsCode(createNotifierHandlers({ botTokenFile: botFile('not-a-token'), chatId: 4242, fetchImpl: tg.fetchImpl }).owner_notifier.send_notice({ text: notice(), dedupe_key: null }, {}), 'NOTIFIER.TOKEN_UNREADABLE', { certain: true })
  await rejectsCode(createNotifierHandlers({ botTokenFile: botFile(), chatId: 4242, fetchImpl: async () => { throw new Error(`connect ${BOT}`) } }).owner_notifier.send_notice({ text: notice(), dedupe_key: null }, {}), 'NOTIFIER.TRANSPORT_FAILED')
  assert.throws(() => createNotifierHandlers({ botTokenFile: botFile(), chatId: -100123, fetchImpl: tg.fetchImpl }), /NOTIFIER\.OWNER_CHAT_NOT_CONFIGURED/, 'never a group or channel')
  assert.throws(() => createNotifierHandlers({ botTokenFile: 'bot.token', chatId: 4242, fetchImpl: tg.fetchImpl }), /NOTIFIER\.TOKEN_FILE_NOT_CONFIGURED/)
})

const rsaFile = () => { const f = path.join(tmp('dh3e2-app-'), 'app.key'); writeFileSync(f, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })); return f }
/** a GitHub double for the reader account: token mint + the minimal delivery world */
function readerGitHub() {
  const main = SHA('a'); const head = SHA('b'); const calls = []
  const fetchImpl = async (url, o = {}) => {
    const u = new URL(url); calls.push({ path: u.pathname, auth: o.headers?.authorization ?? null, method: o.method ?? 'GET' })
    if (u.pathname === '/app/installations/77/access_tokens') return reply(201, { token: GH_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { ...ROLE_TOKEN_PERMISSIONS.delivery_verifier }, repositories: [{ full_name: REPO }] })
    const q = u.pathname.replace(`/repos/${REPO}/`, '')
    if (q === 'git/ref/heads/main') return reply(200, { object: { sha: main } })
    if (q === 'git/matching-refs/heads/dh3') return reply(200, [{ ref: 'refs/heads/dh3/task-1', object: { sha: head } }])
    if (q === 'git/matching-refs/tags/p10-claim') return reply(200, []) // Gamma E-2: the view also lists the production claim tags (none here)
    if (q === 'commits') return reply(200, [{ sha: main, parents: [], commit: { tree: { sha: SHA('d') } } }]) // Gamma C-8: the release ancestry of main (one root commit here)
    if (q === 'pulls') return reply(200, [])
    if (q.endsWith('/runs')) return reply(200, { total_count: 0, workflow_runs: [] })
    if (q.startsWith('contents/.github/workflows/')) return reply(200, { type: 'file', sha: SHA('f') })
    return reply(404, { message: 'Not Found' })
  }
  return { fetchImpl, calls }
}
function readerFixture() {
  const keyDir = tmp('dh3e2-rk-'); const stateDir = tmp('dh3e2-rs-'); CheckpointStore.initialize(stateDir, { ledgerIdentity: 'ledger-1' })
  const config = { repository: REPO, appId: 123, installationId: 77, privateKeyFile: rsaFile(), policyPin: 'c'.repeat(64), account: 'dh3-reader' }
  return { config, stateDir, keyHandle: accountKeyHandle({ keyDir, keyId: 'reader-key-1' }) }
}

test('reader assembly: fails closed on every missing owner input at once; composes the reader service, the in-process remote state, the reader fact source and the ONLY issuer factory', async () => {
  assert.deepEqual(assembleReader({ config: null }).problems, ['READER.CONFIG_MISSING'])
  const fx = readerFixture(); const gh = readerGitHub()
  const bad = assembleReader({ admission: OPEN, config: { repository: 'x', appId: 0, installationId: -1, privateKeyFile: 'key.pem', policyPin: 'nope', account: 'dh3-controller', extra: 1, token: GH_TOKEN }, keyHandle: { keyId: 'k', sign: () => ({}) }, stateDir: tmp('dh3e2-empty-'), clientVerifier: null, fetchImpl: gh.fetchImpl })
  for (const p of ['READER.UNKNOWN_CONFIG:extra', 'READER.UNKNOWN_CONFIG:token', 'READER.SECRET_IN_CONFIG', 'READER.REPOSITORY_INVALID', 'READER.INSTALLATION_NOT_CONFIGURED', 'READER.APP_KEY_FILE_MISSING', 'READER.POLICY_PIN_MISSING', 'READER.ACCOUNT_NOT_THE_READER', 'READER.KEY_HANDLE_MISSING', 'READER.CHECKPOINT_STORE:CHECKPOINT_STORE_UNINITIALIZED', 'READER.CLIENT_VERIFIER_MISSING']) assert.ok(bad.problems.includes(p), `${p} in ${JSON.stringify(bad.problems)}`)
  assert.equal(gh.calls.length, 0, 'a refused assembly contacts nothing')
  for (const admission of [undefined, null, {}, { check: true }]) { let r; try { r = assembleReader({ admission, ...fx, clientVerifier: OK, fetchImpl: gh.fetchImpl }) } catch (e) { if (e?.code === 'SERVICE.ADMISSION_MISSING') assert.fail(`${JSON.stringify(admission)}: the assembly names the missing admission itself (READER.ADMISSION_MISSING) and never reaches the service, which would refuse it`); throw e } assert.equal(r.ok, false, 'without an admission nothing is assembled'); assert.ok(r.problems.includes('READER.ADMISSION_MISSING'), `${JSON.stringify(admission)}: ${JSON.stringify(r.problems)}`) }
  const a = assembleReader({ admission: OPEN, ...fx, clientVerifier: OK, fetchImpl: gh.fetchImpl }); assert.equal(a.ok, true, JSON.stringify(a.problems))
  assert.throws(() => a.readerSource.view(), /READER\.VIEW_NOT_LOADED/, 'no view before the reader refreshed it itself')
  assert.equal((await a.refresh()).ok, true); const v = a.readerSource.view(); assert.equal(v.repository, REPO); assert.ok(Object.isFrozen(v), 'a reader-minted, frozen view')
  assert.ok(gh.calls.filter((c) => c.path.startsWith('/repos/')).every((c) => c.auth === `Bearer ${GH_TOKEN}` && c.method === 'GET'), 'read-only, with the reader\'s own installation token')
  const gitFacts = createReaderGitFacts({ candidate: () => null })
  assert.throws(() => a.createIssuer({ policy: { revision: 'd'.repeat(64) }, gitFacts }), /READER\.POLICY_NOT_PINNED/)
  assert.throws(() => a.createIssuer({ policy: { revision: 'c'.repeat(64) }, gitFacts: { candidate: () => null } }), /READER\.GIT_FACTS_NOT_INDEPENDENT/)
  assert.throws(() => a.createIssuer({ policy: { revision: 'c'.repeat(64) }, gitFacts, keyId: 'someone-else' }), /READER\.KEY_NOT_THIS_ACCOUNT/)
  // Gamma E-3 (AC-4, P12.3 / P12.4): the issuer's restore authority and key id come from a SIGNED policy (synthetic root); an unsigned policy, a caller-chosen restore authority or another key refuse
  assert.throws(() => a.createIssuer({ policy: { revision: 'c'.repeat(64) }, gitFacts }), /READER\.LIVE_AUTHORITY_REFUSED:POLICY\.NOT_SIGNED/, 'a merely pinned (unsigned) policy grants no live authority')
  const keys = makeKeys(); keys.trusted_keys['reader-key-1'] = keys.trusted_keys['k-delivery_verifier']; delete keys.trusted_keys['k-delivery_verifier']
  const sp = makeSignedPolicy({ keys }); assert.ok(sp.policy, sp.problems?.join())
  const a2 = assembleReader({ admission: OPEN, ...fx, config: { ...fx.config, policyPin: sp.policy.revision }, clientVerifier: OK, fetchImpl: gh.fetchImpl }); assert.equal(a2.ok, true)
  // Gamma E-3 (AC-4, P12.1): the reader's revocation witness is the external RevocationWitness pinned to the SIGNED policy's revocation authority; anything else refuses before the issuer exists
  const polRev = Object.fromEntries(sp.envelope.bundle.contract.live_authority.revocation_authority.keys.map((k) => [k.key_id, { public_key: k.spki }]))
  const witnessFor = (keys) => RevocationWitness.initialize(path.join(tmp('dh3e2-w-'), 'w.json'), { ledgerIdentity: 'ledger-1', revocationKeys: keys })
  const witness = witnessFor(polRev)
  assert.throws(() => a2.createIssuer({ policy: sp.policy, gitFacts }), /READER\.REVOCATION_WITNESS_NOT_POLICY_BOUND/, 'no witness: no restore seal could be bound to the revocation authority')
  assert.throws(() => a2.createIssuer({ policy: sp.policy, gitFacts, revocationWitness: () => ({ ok: true, head: null, authority: 'f'.repeat(64) }) }), /READER\.REVOCATION_WITNESS_NOT_POLICY_BOUND/, 'a caller\'s read function is constructor authority')
  const foreign = { [Object.keys(polRev)[0]]: { public_key: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }
  assert.throws(() => a2.createIssuer({ policy: sp.policy, gitFacts, revocationWitness: witnessFor(foreign) }), /READER\.REVOCATION_WITNESS_NOT_POLICY_BOUND/, 'a witness pinned to another key set (same key id)')
  assert.throws(() => a2.createIssuer({ policy: sp.policy, gitFacts, revocationWitness: witness, reader: { view: () => ({}) } }), /ISSUER\.INDEPENDENCE_OVERRIDE_REFUSED:reader/, 'composed through the independent factory: a controller-supplied reader is refused')
  assert.throws(() => a2.createIssuer({ policy: sp.policy, gitFacts, revocationWitness: witness, restoreAuthorities: [{ key_id: 'x', public_key: 'y' }] }), /READER\.CONSTRUCTOR_AUTHORITY_REFUSED:restoreAuthorities/)
  // every READ re-checks the store: a store re-pinned to another authority after binding is refused at its next read
  const fp = liveAuthorityFromPolicy(sp.policy, { roles: ['delivery_verifier'] }).authority.revocationAuthority; const read = policyBoundWitnessRead(witness, fp)
  assert.equal(read('ledger-1').ok, true); assert.equal(policyBoundWitnessRead({ read: () => ({ ok: true, authority: fp }), pinnedAuthority: () => ({ ok: true, authority: fp }) }, fp), null, 'a look-alike witness')
  const wfile = path.join(tmp('dh3e2-w2-'), 'w.json'); const w2 = RevocationWitness.initialize(wfile, { ledgerIdentity: 'ledger-1', revocationKeys: polRev }); const read2 = policyBoundWitnessRead(w2, fp); assert.equal(read2('ledger-1').ok, true)
  writeFileSync(wfile, readFileSync(witnessFor(foreign).file)); assert.deepEqual(read2('ledger-1'), { ok: false, code: 'REVOCATION.WITNESS_NOT_POLICY_AUTHORITY' })
  const other = makeSignedPolicy(); const a3 = assembleReader({ admission: OPEN, ...fx, config: { ...fx.config, policyPin: other.policy.revision }, clientVerifier: OK, fetchImpl: gh.fetchImpl })
  assert.throws(() => a3.createIssuer({ policy: other.policy, gitFacts }), /READER\.KEY_NOT_THE_POLICY_KEY/, 'the policy names another delivery_verifier key than this account holds')
})

test('END TO END (inert): controller IPC client -> loopback account services -> GitHub / Telegram handlers with an injected fetch; the controller side accepts exactly the normalized answers, and no secret crosses', async () => {
  const fx = readerFixture(); const gh = readerGitHub()
  const reader = assembleReader({ admission: OPEN, ...fx, clientVerifier: OK, fetchImpl: gh.fetchImpl }); assert.equal(reader.ok, true)
  // merger broker with its own fence
  const base = SHA('a'); const head = SHA('b'); const merge = SHA('e')
  const approved = approvalWorld({ repository: REPO, number: 7, branch: 'dh3/task-1', head_sha: head, tree_sha: SHA('d'), main_sha: base }); const approval = approved.approval('merge_pull')
  const mergeFetch = async (url, o = {}) => { const p = new URL(url).pathname
    if (p === `/repos/${REPO}/pulls/7` && (o.method ?? 'GET') === 'GET') return reply(200, { number: 7, state: 'open', head: { ref: 'dh3/task-1', sha: head, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } })
    if (p === `/repos/${REPO}/pulls/7/merge`) return reply(200, { merged: true, sha: merge, message: 'merged' })
    if (p === `/repos/${REPO}/git/commits/${head}`) return reply(200, { sha: head, tree: { sha: SHA('d') } })
    if (p === `/repos/${REPO}/git/ref/heads/main`) return reply(200, { object: { sha: base } })
    if (p === `/repos/${REPO}/git/commits/${merge}`) return reply(200, { parents: [{ sha: base }, { sha: head }] })
    return reply(404, {}) }
  const fence = { admit: (g) => (g && g.gen === 7 ? { ok: true, generation: 7 } : { ok: false, code: 'GENERATION.STALE' }) }
  const merger = createAccountService({ admission: OPEN, role: 'merge', account: 'dh3-merger', fence, clientVerifier: OK, handlers: brokerHandlersOfAnyMilestone({ role: 'merge', client: createGitHubClient({ repository: REPO, token: async () => GH_TOKEN, fetchImpl: mergeFetch }), approvals: approved.verifier }) })
  const tg = telegram(); const notifier = createAccountService({ admission: OPEN, role: 'notifier', account: 'dh3-notifier', fence, clientVerifier: OK, handlers: createNotifierHandlers({ botTokenFile: botFile(), chatId: 4242, fetchImpl: tg.fetchImpl }) })
  const eps = { r: endpoint(), m: endpoint(), n: endpoint() }
  await reader.service.listen(eps.r); await merger.listen(eps.m); await notifier.listen(eps.n)
  const seen = []; const capture = (t) => async (op, args, o) => { const r = await t(op, args, o); seen.push(JSON.stringify(r)); return r }
  try {
    const rt = capture(createPortTransport({ portId: 'remote_reader', ipc: createIpcClient({ endpoint: eps.r, role: 'delivery_verifier', expectedSid: sid(3), peerVerifier: OK }), timeoutMs: 10_000 }))
    const remote = createRemoteStateReader({ port: { call: (op, args) => rt(op, args, {}) }, custody: { credentialFor: () => ({ scope: 'delivery_verifier' }) }, clock: Date.now, repository: REPO })
    assert.equal((await remote.refresh()).ok, true, 'the controller-side reader accepts the reader account\'s answer'); assert.equal(remote.view().refs['dh3/task-1'], head)
    const mt = capture(createPortTransport({ portId: 'merger', ipc: createIpcClient({ endpoint: eps.m, role: 'merge', expectedSid: sid(5), peerVerifier: OK }), timeoutMs: 10_000 }))
    await rejectsCode(mt('merge_pull', { number: 7, sha: head, merge_method: 'merge', approval }, {}), 'SERVICE.REFUSED.GENERATION_MISSING', { uncertain: false })
    await rejectsCode(mt('merge_pull', { number: 7, sha: head, merge_method: 'squash', approval }, { generation: { gen: 7 } }), 'BROKER.REFUSED:MERGE_PULL.METHOD_NOT_MERGE_COMMIT', { uncertain: false })
    await rejectsCode(mt('merge_pull', { number: 7, sha: head, merge_method: 'merge', approval: { ...approval, evidence: approval.evidence.slice(1) } }, { generation: { gen: 7 } }), 'BROKER.REFUSED:MERGE_PULL.APPROVAL.MISSING_DELIVERY_VERIFICATION', { uncertain: false })
    const m = await mt('merge_pull', { number: 7, sha: head, merge_method: 'merge', approval }, { generation: { gen: 7 } })
    assert.equal(confirmResponse('merge_pull_request', { merge_method: 'merge', expected_base_sha: base, head_sha: head }, m.body).ok, true, 'the merge controller confirms the broker answer')
    const nt = capture(createPortTransport({ portId: 'owner_notifier', ipc: createIpcClient({ endpoint: eps.n, role: 'notifier', expectedSid: sid(8), peerVerifier: OK }), timeoutMs: 10_000 }))
    const n = await nt('send_notice', { text: notice(), dedupe_key: 'ev-9' }, { generation: { gen: 7 } }); assert.equal(validateResponse('owner_notifier', 'send_notice', n).ok, true); assert.equal(n.body.delivered, true)
    for (const s of seen) assert.ok(!s.includes(GH_TOKEN) && !s.includes(BOT) && !s.includes('ghs_'), 'no token in any answer the controller received')
  } finally { await reader.service.close({ graceMs: 50 }); await merger.close({ graceMs: 50 }); await notifier.close({ graceMs: 50 }) }
})
