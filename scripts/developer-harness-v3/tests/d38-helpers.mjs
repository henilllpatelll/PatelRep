// D3.8 test helpers (not a test file). Everything is SIMULATED: temp ledgers, the simulated GitHub + production world, generated TEST keys, a fake Telegram. No network, no real token.
import { Ledger } from '../orchestrator/ledger/ledger.mjs'
import { createProjection } from '../ops/projection/index.mjs'
import { observeAll } from '../ops/observer.mjs'
export * from './d37-helpers.mjs'
import { rh, api, st, tmp, toMergeEligible, AUTHORITY_CONFIG, HISTORICAL_CONFIGS } from './d37-helpers.mjs'
import path from 'node:path'
import { sealAfterRestore } from '../orchestrator/ledger/disaster-recovery.mjs'
import { DeliveryIssuer } from '../orchestrator/issuer/delivery-issuer.mjs'
import { RESTORE_SEAL_READER_EXTENSION } from '../orchestrator/issuer/release-reader.mjs'
import { RestoreSealGate } from '../orchestrator/restore/restore-seal.mjs'

/**
 * D3.9-R2 (H1 + doc 63 §5): restore the copied backup `file` (opened as `R`) the SUPPORTED way — the fixture authority's admission, the safety seal, the READER over the restored file sealing it — and return the
 * verified RestoreSealGate the owner path needs on a restored ledger (`OwnerDecisions({ sealGate })`). Test configuration: the gate's re-verification window is unbounded (production gates re-verify every tick).
 */
export async function restoreUnderSeal(h, R, file, m) {
  sealAfterRestore(R, { manifest: m, admission: h.restoreAuthority.admit({ ledgerIdentity: R.meta('ledger_id'), manifestSha256: m.sha256, at: h.clock.now() }) })
  const ro = Ledger.openReadOnly(file, { clock: h.clock.now })
  const reader = new DeliveryIssuer({ identity: 'delivery_verifier', keyId: h.pol.keyIds.delivery_verifier, keyDir: h.dirs.keys, ledger: ro, policy: h.policy, reader: { view: () => h.github.view(), jobLog: () => null }, facts: {}, clock: h.clock.now, storeFile: path.join(path.dirname(file), `reader-${path.basename(file)}.sqlite`), extensions: [RESTORE_SEAL_READER_EXTENSION], restoreAuthorities: [h.restoreAuthority.authority], restoreEpochWitness: (id) => h.restoreAuthority.attestEpoch({ ledgerIdentity: id, at: h.clock.now() }) })
  const sealGate = new RestoreSealGate({ ledger: R, policy: h.policy, fetchSeal: async () => reader.handle('observe_restore_seal', {}), now: h.clock.now, reverifyMs: Number.MAX_SAFE_INTEGER })
  const v = await sealGate.ensure(); if (!v.ok) throw new Error(`restoreUnderSeal: ${v.code}`)
  return { sealGate, close: () => { reader.close(); ro.close() } }
}

/** A release harness + a READ-ONLY ledger handle + the shared projection over it (what the dashboard and the Telegram router consume). */
export async function opsHarness(o = {}) {
  const h = await rh(o)
  const ro = Ledger.openReadOnly(h.dirs.ledger, { clock: h.clock.now })
  const projection = createProjection({ ledger: ro, policy: h.policy, clock: h.clock.now, sensitivity: o.sensitivity ?? 'local' })
  const close = () => { ro.close(); h.close() }
  return { ...h, ro, projection, close, observe: () => observeAll(h.ledger, h.adapters, { now: h.clock.now() }) }
}
/** Drive everything (engine, delivery, merge, release) until the predicate holds. */
export const run = (h, until, maxRounds = 3000) => h.drive({ until, maxRounds })
export { rh, api, st, tmp, toMergeEligible }

// ---- notification helpers (D3.8 Workstream 2) ----
import { createFanoutNotifier, fanOut } from '../ops/notify/fanout.mjs'
import { TelegramDelivery } from '../ops/notify/delivery.mjs'
import { createFakeTelegram } from '../ops/sim/fake-telegram.mjs'
import { FixtureClock } from '../orchestrator/sim/harness.mjs'
import { enqueueOutbox } from '../orchestrator/ledger/intents.mjs'
export { createFanoutNotifier, fanOut, TelegramDelivery, createFakeTelegram, FixtureClock, enqueueOutbox }

/** A bare in-memory ledger on a fixture clock + fake Telegram + the delivery worker (no engine). */
export function bareNotify(o = {}) {
  const clock = o.clock ?? new FixtureClock(); const L = Ledger.open(':memory:', { clock: clock.now }); const tg = createFakeTelegram({ clock: clock.now })
  const worker = new TelegramDelivery({ ledger: L, transport: tg.transport, chatId: tg.ownerChat, cfg: { sendTimeoutMs: 40, ...(o.delivery ?? {}) }, rng: () => 0.5 })
  const emit = (kind, payload, { taskId = null, key = `k-${Math.random()}` } = {}) => { enqueueOutbox(L, { taskId, kind, dedupeKey: key, payload }); const row = L.db.prepare('SELECT * FROM outbox WHERE dedupe_key=?').get(key); return fanOut(L, { ...row, payload: JSON.parse(row.payload_json) }, o.fanout) }
  const rows = (sql = '1=1') => L.db.prepare(`SELECT * FROM notification_deliveries WHERE ${sql} ORDER BY delivery_id`).all()
  return { L, clock, tg, worker, emit, rows, close: () => L.close() }
}
/** The full release harness whose engine notifies through the LOCAL fan-out, with a fake Telegram + worker beside it. */
export async function notifyHarness(o = {}) {
  const h = await opsHarness(o); h.adapters.notifier = createFanoutNotifier(h.ledger, o.fanout)
  const tg = createFakeTelegram({ clock: h.clock.now }); const worker = new TelegramDelivery({ ledger: h.ledger, transport: tg.transport, chatId: tg.ownerChat, cfg: { sendTimeoutMs: 40, ...(o.delivery ?? {}) }, rng: () => 0.5 })
  return { ...h, tg, worker }
}

// ---- owner-decision helpers (D3.8 Workstream 5) ----
import { OwnerDecisions } from '../ops/owner/decision.mjs'
import { issueChallenge } from '../ops/owner/challenge.mjs'
import { signOwnerDecision } from '../ops/owner-signer/signer.mjs'
export { OwnerDecisions, issueChallenge, signOwnerDecision, Ledger }

/**
 * P11 MODE (D3.8 remediation H): with `DH3_P11=1` the SAME suites run on the DISPOSABLE P11 configuration — the repository authority (or P8) with the protected proposal P11 applied on a temp copy, the owner key registered
 * under the dedicated `owner` identity and the signer issuing as `owner`. The repository itself is never patched. `d38-rem-p11.test.mjs` spawns those suites with this variable set.
 */
export const P11_MODE = process.env.DH3_P11 === '1'
// D3.9-R2 (R4): in the INTEGRATED configuration (DH3_AUTHORITY_CONFIG=integrated, a digest-recognized post-integration checkout) P11 IS the repository authority: the owner key is registered under the dedicated `owner`
// identity (the intended P11 transition — owner authentication is unchanged, only the identity name) and every configuration is the repository's own authority with test activation (nothing reconstructed)
// D3.9-F1: the SAME resolved configuration as d37-helpers (digest-recognized; an absent variable is `integrated` on a post-integration checkout) — this file no longer reads the variable itself. The labelled HISTORICAL
// `pre_integration` configuration is passed through untouched in every mode (identities are then the caller's explicit choice).
const INTEGRATED = AUTHORITY_CONFIG === 'integrated'
export const OWNER_IDENTITY = P11_MODE || INTEGRATED ? 'owner' : 'task_ingress'
const cfgFor = (c) => (HISTORICAL_CONFIGS.includes(c) ? c : INTEGRATED ? (c === 'authoritative' ? c : 'authoritative_test') : P11_MODE ? ({ p8: 'p8p11', authoritative_test: 'p11' })[c] ?? c : c)
/** The repository authority + an ISOLATED TEST owner key (identity task_ingress today, `owner` in P11 mode; its own key id) pinned in a temp-only policy; the controller side gets only the key id. */
export async function ownerHarness(o = {}) {
  const h = await opsHarness({ extraKeys: [{ name: 'owner_decision', identity: OWNER_IDENTITY }], ...o, config: cfgFor(o.config ?? 'authoritative_test') })
  h.ownerIdentity = OWNER_IDENTITY
  const ownerKeyId = h.pol.keyIds.owner_decision
  const od = new OwnerDecisions({ ledger: h.ledger, engine: h.engine, policy: h.policy, ownerKeyIds: [ownerKeyId], validate: h.authority?.evidence?.validateEvidence }); od.install()
  const ask = (taskId, action, channel = 'dashboard', extra = {}) => issueChallenge(h.ledger, h.policy, { taskId, action, channel, ...extra })
  const sign = (ch, over = {}) => signOwnerDecision({ document: ch.document, claimedId: ch.challenge.challenge_id, keyDir: h.dirs.keys, keyId: ownerKeyId, confirm: () => true, now: h.clock.now(), issuerIdentity: OWNER_IDENTITY, ...over })
  const block = (taskId, reason = 'OWNER_AUTH_EXPIRED', codes = ['AUTH.LOGIN_EXPIRED']) => h.engine.applyWait(taskId, { kind: 'blocked', reason, codes })
  return { ...h, od, ownerKeyId, ask, sign, block }
}

// ---- Telegram bot helpers (D3.8 Workstream 4) ----
import { TelegramBot } from '../ops/telegram/bot.mjs'
export { TelegramBot, createProjection }
/** Owner harness + fake Telegram + a REMOTE-sensitivity projection + the bot. The bot holds the controller's WRITE handle; the projection reads through the read-only handle. */
export async function botHarness(o = {}) {
  const h = await ownerHarness(o); const tg = createFakeTelegram({ clock: h.clock.now })
  const remote = createProjection({ ledger: h.ro, policy: h.policy, clock: h.clock.now, sensitivity: 'remote' })
  const mk = (extra = {}) => new TelegramBot({ ledger: h.ledger, projection: remote, transport: tg.transport, ownerUserId: tg.ownerId, ownerChatId: tg.ownerChat, decisions: h.od, policy: h.policy, cfg: { pollTimeoutMs: 80, replyTimeoutMs: 80, ...(o.bot ?? {}), ...extra } })
  const bot = mk()
  const say = async (text, over = {}) => { tg.message({ text, ...over }); const before = tg.state.delivered.length; const r = await bot.pollOnce(); return { r, replies: tg.state.delivered.slice(before).map((m) => m.text) } }
  return { ...h, tg, bot, mk, remote, say }
}
