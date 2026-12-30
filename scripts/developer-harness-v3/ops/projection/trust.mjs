// Developer Harness V3 (D3.9-E) — the TRUST CONTROLS section of the operations health projection: emergency containment, restore seal, single-controller exclusion.
//
// READ-ONLY: it reads the controller's persisted reports (`controller_observations`, written by ops/trust-observer.mjs) and the ledger's own append-only records; it calls no component, requests no seal, probes nothing.
// Every control is reported with (1) its domain value, (2) a TRUST STATE that says how far that value may be believed, (3) its freshness and provenance, (4) its limitations and the open gates it depends on.
//
// TRUST STATES (exactly one per control):
//   independently_verified  a source the controller cannot write was verified by THIS layer AND the gates that provision that independence are closed. UNREACHABLE today: no viewer-verified independent source is wired
//                           and every dependency gate is open — the state exists so the claim is impossible to make by accident, and trustState() is the only place that can produce it.
//   simulated               a CURRENT report of a simulated / fixture-tested control (the only way a current report appears while V3 is inactive).
//   reported                a CURRENT controller self-report outside simulation (cannot occur while V3 is inactive).
//   stale                   the report is older than its freshness bound, or is about a superseded restore epoch / generation: it is kept only as "last reported".
//   invalid                 the report is malformed, from the future, or CONTRADICTED by the ledger's own append-only records.
//   unavailable             the control (or its reader) could not be read, is not configured, or reported without a check time.
//   unknown                 no report exists.
// A POSITIVE claim (clear / held / sealed) is surfaced as the control's value ONLY while its trust state is simulated / reported / independently_verified; otherwise the value is `unverified` and the claim is kept as
// `last_reported`. A RESTRICTIVE state (engaged, lost, refused, untrusted) is always surfaced: showing a restriction can never grant anything. Nothing here is ever "healthy" because a field is absent, a fixture says so,
// the controller says so, or a reader failed.
import { GATES } from '../../orchestrator/activation-gates.mjs'
import { START_MILESTONE, gateSatisfiedUnder, milestoneActive } from '../../orchestrator/milestone-state.mjs'
import { restoreHistory } from '../../orchestrator/restore/restore-seal.mjs'
import { readGenerationLog } from '../../orchestrator/exclusion/generation.mjs'
import { fact, latestObservation } from './core.mjs'
import { TRUST_KIND, TRUST_SUBJECTS, TRUST_FRESH_MS, readExclusionLosses } from '../trust-observer.mjs'
import { safeText } from '../redact.mjs'

export const TRUST_STATES = Object.freeze(['independently_verified', 'simulated', 'reported', 'stale', 'invalid', 'unavailable', 'unknown'])
/** The gates that must be CLOSED before a control could ever be called independently verified (null = no independent source exists at all). */
export const INDEPENDENCE_GATES = Object.freeze({ containment: null, restore_seal: Object.freeze(['G-ISSUER-ACCOUNTS', 'G-LEDGER-FRESHNESS-WITNESS']), exclusion: Object.freeze(['G-CONTROLLER-EXCLUSION']) })
// [gate, text]: a limitation that ends when that gate is satisfied; it is shown with the gate's real status and never outlives it (limitationsOf)
const LIMITATIONS = Object.freeze({
  containment: Object.freeze(['the switch location and its ACL are not provisioned; the report is the controller\'s own', 'an unreadable switch engages containment (fail closed); an absent switch only means "not set"', 'no independent attester of the switch state exists']),
  restore_seal: Object.freeze(['this layer reports the gate\'s outcome and does not re-verify the reader\'s signature', Object.freeze(['G-ISSUER-ACCOUNTS', 'the reader is not proven to run under an OS account of its own']), 'interference BEFORE the reader reads is sealed in', Object.freeze(['G-LEDGER-FRESHNESS-WITNESS', 'no independent freshness witness account'])]),
  exclusion: Object.freeze([Object.freeze(['G-CONTROLLER-EXCLUSION', 'no OS-backed, account-bound exclusion is accepted']), 'a fixture or simulated exclusion is never accepted by a live path']),
})

/**
 * The ONLY place that can return `independently_verified`. `viewerVerified` must be true only when THIS layer verified a source the controller cannot write; `gates` defaults to the real activation gates.
 * @returns {'independently_verified'|'simulated'|'reported'|'stale'|'invalid'|'unavailable'|'unknown'}
 */
export function trustState({ present, valid, fresh, unavailable = false, simulated = true, viewerVerified = false, component = null, gates = GATES }) {
  if (!present) return 'unknown'
  if (!valid) return 'invalid'
  if (unavailable) return 'unavailable' // a control that could not be read makes no positive claim, fresh or not
  if (!fresh) return 'stale'
  const need = component ? INDEPENDENCE_GATES[component] ?? null : null
  if (viewerVerified === true && need !== null && need.every((id) => gates.find((g) => g.id === id)?.status === 'closed')) return 'independently_verified'
  return simulated ? 'simulated' : 'reported'
}
const believed = (t) => t === 'simulated' || t === 'reported' || t === 'independently_verified'
const dependenciesOf = (component) => (INDEPENDENCE_GATES[component] ?? []).map((id) => ({ gate: id, status: GATES.find((g) => g.id === id)?.status ?? 'unknown' }))

const limitationsOf = (component, activation) => LIMITATIONS[component].flatMap((x) => { if (typeof x === 'string') return [x]; const gate = GATES.find((g) => g.id === x[0]); return gate && gateSatisfiedUnder(gate, activation) ? [] : [`${x[1]} (${x[0]} ${gate?.status ?? 'unknown'})`] })

/** Common envelope for one control: a freshness fact over the last report, the trust state, limitations and dependencies. */
function shape(component, { obs, p, now, trust, value, positive, restrictive, detail = {}, freshMs, note = null, activation = null }) {
  const last = p && positive !== null ? positive : null
  return {
    component, value: restrictive || believed(trust) || positive === null ? value : 'unverified', trust, ...(restrictive || believed(trust) || positive === null ? {} : { last_reported: last }),
    report: obs ? fact({ state: safeText(p?.state ?? null, 20) || null }, { asOf: Number.isFinite(p?.checked_at) ? p.checked_at : null, freshUntil: Number.isFinite(obs.fresh_until) ? obs.fresh_until : null, now, basis: `${component} report written by the controller observer (a self-report)` }) : fact(null, { now, basis: `no ${component} report has ever been recorded` }),
    provenance: { source: 'controller_report', independent: false, recorded_at: obs?.recorded_at ?? null, observation: obs ? obs.obs_id : null, fresh_ms: freshMs },
    ...detail, limitations: limitationsOf(component, activation), depends_on: dependenciesOf(component), ...(note ? { note } : {}),
  }
}
const parsePayload = (obs, now, states, extra = () => true) => {
  const p = obs?.payload
  if (!obs || !p || typeof p !== 'object' || !states.includes(p.state) || !extra(p)) return { ok: false }
  const known = p.state !== 'unknown' && p.state !== 'unavailable' ? Number.isFinite(p.checked_at) : true
  if (!known) return { ok: false }
  if (Number.isFinite(p.checked_at) && p.checked_at > now + 60_000) return { ok: false, future: true } // a check from the future is not a check
  return { ok: true, p }
}
// D3.9-R A7 (SEC-07): freshness is the VIEWER's bound — the writer can shorten it (fresh_until) but never extend it; a check time in the future is not fresh
export const TRUST_FRESH_MAX_MS = 10 * 60_000
const viewerBound = (cfg) => Math.min(Number.isSafeInteger(cfg?.trustFreshMs) && cfg.trustFreshMs > 0 ? cfg.trustFreshMs : TRUST_FRESH_MS, TRUST_FRESH_MAX_MS)
const freshOf = (obs, p, now, cfg = {}) => Number.isFinite(p.checked_at) && p.checked_at <= now + 60_000 && now - p.checked_at <= viewerBound(cfg) && (!Number.isFinite(obs.fresh_until) || now < obs.fresh_until)
const simulatedNow = (cfg) => milestoneActive(START_MILESTONE, cfg?.activation) !== true

export function containmentOf(L, now, cfg = {}) {
  const obs = latestObservation(L, TRUST_KIND, TRUST_SUBJECTS.containment); const recorded = L.meta('containment_state') // the controller's own durable state, written when it saw the switch change
  const hist = L.db.prepare("SELECT kind, at FROM recovery_history WHERE kind IN ('containment_engaged','containment_released') AND task_id IS NULL ORDER BY recovery_id DESC LIMIT 1").get()
  const engagements = L.db.prepare("SELECT COUNT(*) c FROM recovery_history WHERE kind='containment_engaged' AND task_id IS NULL").get().c
  const detail = { emergency: false, recorded_state: recorded ?? null, last_transition: hist ? { kind: hist.kind, at: hist.at } : null, engagements }
  const pr = obs ? parsePayload(obs, now, ['engaged', 'clear', 'unknown', 'unavailable']) : { ok: false }
  const reportedEngaged = pr.ok && pr.p.state === 'engaged'
  // D3.9-R2 (OPS-4): the durable record is the APPEND-ONLY history (its latest engaged / released transition), combined RESTRICTIVELY with the mutable `containment_state` mirror — rewriting or deleting the mirror
  // can never hide an engagement the history records (either source saying engaged is engaged)
  const recordedEngaged = recorded === 'engaged' || hist?.kind === 'containment_engaged'
  // the durable record and the report must agree about a RELEASE: a report of "clear" while the controller's own record still says engaged is a contradiction (and the engaged side wins)
  const conflict = pr.ok && pr.p.state === 'clear' && recordedEngaged
  const valid = pr.ok && !conflict
  const t = trustState({ present: !!obs && !(pr.ok && pr.p.state === 'unknown'), valid, fresh: pr.ok && freshOf(obs, pr.p, now, cfg), unavailable: pr.ok && pr.p.state === 'unavailable', simulated: simulatedNow(cfg), component: 'containment' })
  const engaged = reportedEngaged || recordedEngaged
  const value = engaged ? 'engaged' : pr.ok && pr.p.state === 'clear' ? 'clear' : 'unknown'
  const r = shape('containment', { activation: cfg.activation, obs, p: pr.ok ? pr.p : null, now, trust: t, value, positive: value === 'clear' ? 'clear' : null, restrictive: engaged, freshMs: cfg.trustFreshMs ?? TRUST_FRESH_MS,
    detail: { ...detail, emergency: engaged, ...(engaged ? { engaged_reason: safeText(pr.ok ? pr.p.reason : null, 120) || null, engaged_since: pr.ok && Number.isFinite(pr.p.since) ? pr.p.since : null, engaged_basis: reportedEngaged ? 'controller report' : 'the controller\'s durable record' } : {}) },
    note: conflict ? 'the report says clear but the controller\'s durable record still says engaged: shown as engaged' : engaged && !reportedEngaged ? 'engaged according to the durable record; no current report says so' : null })
  return r
}

export function restoreSealOf(L, now, cfg = {}) {
  const obs = latestObservation(L, TRUST_KIND, TRUST_SUBJECTS.restore_seal); const rs = restoreHistory(L) // derived from the APPEND-ONLY restore history, not from the report
  const refused = L.meta('restore_seal_refused')
  const detail = { restored: rs.restored, epoch: rs.epoch, refusal_code: refused ? safeText(refused, 60) : null }
  const pr = obs ? parsePayload(obs, now, ['verified', 'unrestored', 'refused', 'unavailable', 'unknown'], (p) => typeof p.epoch !== 'string' || p.epoch.length <= 80) : { ok: false }
  // the ledger's own history is authoritative about WHETHER it was restored and in WHICH epoch: a report that disagrees about that is invalid, a report about an older epoch is stale
  const contradicts = pr.ok && ((pr.p.state === 'verified' && !rs.restored) || (pr.p.state === 'unrestored' && rs.restored))
  const superseded = pr.ok && !contradicts && (pr.p.state === 'verified' || pr.p.state === 'refused') && pr.p.epoch !== rs.epoch
  const t = trustState({ present: !!obs && !(pr.ok && pr.p.state === 'unknown'), valid: pr.ok && !contradicts, fresh: pr.ok && !superseded && freshOf(obs, pr.p, now, cfg), unavailable: pr.ok && pr.p.state === 'unavailable', simulated: simulatedNow(cfg), component: 'restore_seal' })
  // a durable refusal (the gate recorded `restore_seal_refused` and has not cleared it by a later verified pass) is restrictive and always surfaced
  const refusedNow = rs.restored && !!refused || (pr.ok && !contradicts && !superseded && pr.p.state === 'refused')
  const reportedPositive = pr.ok && pr.p.state === 'verified' && !contradicts && !superseded && rs.restored
  const value = refusedNow ? 'refused' : reportedPositive ? 'restored_sealed' : rs.restored ? 'restored_not_shown_verified' : pr.ok && pr.p.state === 'unrestored' && !contradicts ? 'not_restored' : 'unknown'
  return shape('restore_seal', { activation: cfg.activation, obs, p: pr.ok ? pr.p : null, now, trust: t, value, positive: reportedPositive ? 'restored_sealed' : value === 'not_restored' ? 'not_restored' : null, restrictive: refusedNow || value === 'restored_not_shown_verified', freshMs: cfg.trustFreshMs ?? TRUST_FRESH_MS, detail,
    note: contradicts ? 'the report contradicts the ledger\'s append-only restore history' : superseded ? 'the report is about an earlier restore epoch' : refusedNow ? 'a restored ledger without a verifying seal makes nothing progress' : null })
}

export function exclusionOf(L, now, cfg = {}) {
  const obs = latestObservation(L, TRUST_KIND, TRUST_SUBJECTS.exclusion)
  // the generation log is append-only ledger state; an unreadable / corrupt log is never read as "no generation" (D3.9-R A2). D3.9-R2 (N-4): the projection has no generation authority, so the value is the STRUCTURAL
  // newest generation, used only RESTRICTIVELY (a newer row contradicts a "held" report) and labelled unauthenticated — never as a basis for any positive statement
  let gen = null; try { const g = readGenerationLog(L.db); gen = g.state === 'corrupt' ? null : g.state === 'ok' ? g.generation : 0 } catch { gen = null }
  const pr = obs ? parsePayload(obs, now, ['held', 'lost', 'untrusted', 'none', 'unavailable'], (p) => ['simulated', 'os_fixture', 'os_lock', 'untrusted', 'none'].includes(p.kind) && (p.generation === null || Number.isSafeInteger(p.generation))) : { ok: false }
  // a report that says "held at generation g" while the ledger already records a NEWER generation is contradicted: another holder took over (or the report is old). A corrupt log contradicts every "held".
  const takenOver = pr.ok && pr.p.state === 'held' && (gen === null || (Number.isSafeInteger(pr.p.generation) && gen > pr.p.generation))
  const untrusted = pr.ok && pr.p.state === 'untrusted'
  const t = trustState({ present: !!obs, valid: pr.ok && !takenOver && !untrusted, fresh: pr.ok && freshOf(obs, pr.p, now, cfg), unavailable: pr.ok && (pr.p.state === 'none' || pr.p.state === 'unavailable'), simulated: simulatedNow(cfg) || (pr.ok && pr.p.kind !== 'os_lock'), component: 'exclusion' })
  // D3.9-R A7 (OPS): a LOST report stays restrictive until an AUTHORITATIVE clear — a newer generation recorded after it (a new acquisition); a later unavailable / unknown report does not clear it
  const stickyLost = (() => { try { const l = L.db.prepare("SELECT obs_id, observed_at FROM controller_observations WHERE kind=? AND subject=? AND json_extract(payload_json,'$.state')='lost' ORDER BY obs_id DESC LIMIT 1").get(TRUST_KIND, TRUST_SUBJECTS.exclusion); if (!l) return false; const g = L.db.prepare("SELECT MAX(at) a FROM recovery_history WHERE kind='controller_generation' AND task_id IS NULL").get().a; return !(Number.isFinite(g) && g > l.observed_at) && !(pr.ok && pr.p.state === 'held') } catch { return true } })() && (!pr.ok || ['unavailable', 'unknown'].includes(pr.p.state)) // sticky only while the LATER report says nothing definite
  // D3.9-R2 (OPS-3): a loss WITHOUT a successor is recorded in the observer's append-only sidecar (the closed handle can write nothing). Read-only, bounded, RESTRICTIVE only: it stays lost until a held report of a NEWER
  // generation checked after it; an unreadable / overflowing sidecar is lost (fail closed). Never termination evidence.
  const losses = typeof cfg.exclusionLossFile === 'string' ? readExclusionLosses(cfg.exclusionLossFile) : null; const lastLoss = losses?.at(-1) ?? null
  const sidecarLost = !!losses && (losses.overflow === true || (!!lastLoss && !(pr.ok && pr.p.state === 'held' && Number.isFinite(pr.p.checked_at) && pr.p.checked_at > lastLoss.at && Number.isSafeInteger(pr.p.generation) && (lastLoss.generation === null || pr.p.generation > lastLoss.generation))))
  const lost = takenOver || (pr.ok && pr.p.state === 'lost') || stickyLost || sidecarLost; const held = pr.ok && pr.p.state === 'held' && !takenOver && !sidecarLost
  const value = lost ? 'lost' : untrusted ? 'untrusted' : held ? 'held' : pr.ok && pr.p.state === 'none' ? 'none_configured' : 'unknown'
  // acceptable by a LIVE path only for an os_lock that is held AND independently verified (trustState: viewer-verified source + closed gate). Nothing here can reach that today, and a controller-reported kind alone never does.
  const liveTrusted = held && t === 'independently_verified' && pr.p.kind === 'os_lock'
  return shape('exclusion', { activation: cfg.activation, obs, p: pr.ok ? pr.p : null, now, trust: t, value, positive: held ? 'held' : null, restrictive: lost || untrusted, freshMs: cfg.trustFreshMs ?? TRUST_FRESH_MS,
    detail: { kind: pr.ok ? pr.p.kind : null, generation: pr.ok ? pr.p.generation : null, ledger_generation: gen, ledger_generation_authenticated: false, acceptable_for_live: liveTrusted === true, os_backed: pr.ok && pr.p.kind === 'os_lock',
      ...(sidecarLost ? { loss_record: { source: 'observer sidecar (controller-written; restrictive only)', at: lastLoss?.at ?? null, generation: lastLoss?.generation ?? null, verified: false, termination_evidence: false, unreadable: losses.overflow === true } } : {}) },
    note: takenOver ? 'the ledger records a newer controller generation than the one reported' : untrusted ? 'the exclusion object was not minted by the trusted module' : sidecarLost ? 'the holder observed its exclusion LOST without a successor (its handle can no longer write); unverified, not termination evidence' : null })
}

/** The whole section. `overall.operationally_verified` is true ONLY when every control is independently_verified — never from a fixture, a self-report, an absent field or a failed reader. */
export function trustControlsOf(L, now, cfg = {}) {
  const c = containmentOf(L, now, cfg); const s = restoreSealOf(L, now, cfg); const x = exclusionOf(L, now, cfg)
  const states = { containment: c.trust, restore_seal: s.trust, exclusion: x.trust }
  const verified = Object.values(states).every((v) => v === 'independently_verified')
  const restrictive = [c.emergency ? 'containment_engaged' : null, s.value === 'refused' || s.value === 'restored_not_shown_verified' ? `restore_seal_${s.value}` : null, x.value === 'lost' || x.value === 'untrusted' ? `exclusion_${x.value}` : null].filter(Boolean)
  // D3.9-R A7: an adverse state is NEVER healthy — any restriction makes the section BLOCKED; anything not current is DEGRADED; only all-current, unrestricted reports are `reported_ok` (still simulated / unverified)
  // what the section rests on, in words: "simulated" while V3 is inactive or while any single report is one of a simulated control
  const count = Object.values(states).filter((v) => v === 'independently_verified').length; const simulated = simulatedNow(cfg) || Object.values(states).includes('simulated')
  const basis = `${simulated ? 'simulated' : 'controller'} self-reports, ${count ? `${count} of ${Object.keys(states).length}` : 'none'} independently verified`
  const status = restrictive.length ? 'blocked' : Object.values(states).some((v) => ['stale', 'invalid', 'unavailable', 'unknown'].includes(v)) ? 'degraded' : 'reported_ok'
  return { containment: c, restore_seal: s, exclusion: x,
    overall: { status, basis, operationally_verified: verified, independently_verified_controls: count, states,
      restrictive: [c.emergency ? 'containment_engaged' : null, s.value === 'refused' || s.value === 'restored_not_shown_verified' ? `restore_seal_${s.value}` : null, x.value === 'lost' || x.value === 'untrusted' ? `exclusion_${x.value}` : null].filter(Boolean),
      note: verified ? 'every control is independently verified' : `${simulated ? 'SIMULATED: these are controller self-reports of fixture-tested controls' : 'These are self-reports of the controller'}; ${count ? `only ${count} of ${Object.keys(states).length} is` : 'none is'} independently verified. Nothing here shows the controller is operationally healthy.` } }
}
