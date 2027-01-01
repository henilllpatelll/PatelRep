// Developer Harness V3 (Milestone 1 package 1, doc 94 D1 to D3) — IS A MILESTONE ACTIVE? The one place that joins the gate register (activation-gates.mjs, literal data), the milestone table (milestones.mjs) and the
// owner-signed activation record. No I/O, no clock, no randomness: a record comes only from a branded activation source, and the source itself decides on every call whether its record is still current.
//   * `closed` and `risk_accepted` satisfy a gate exactly as in the register; `awaiting_acceptance` satisfies it only while a current record of the gate's OWN milestone names it; `open` and `prepared` never do.
//   * a milestone is active only at or below the ceiling, with a current record for itself and for every milestone below it, each record naming exactly the awaiting gates of its milestone, and all their gates satisfied.
//   * a register that does not match the table (a gate without a class, a class without a gate, a double entry) refuses every milestone.
// Nothing here activates anything: today no activation source exists and no gate awaits acceptance, so every answer is "not active".
import { GATES, gateSatisfied } from './activation-gates.mjs'
import { ACTIVATION_SOURCE_BRAND } from './effects/brands.mjs'
import { MILESTONES, MILESTONE_CEILING, classOf, milestonesUpTo, tableProblems, withinCeiling } from './milestones.mjs'

export const AWAITING_ACCEPTANCE = 'awaiting_acceptance'

/** The current activating record of `milestone`, or null: no branded source, no current record, another milestone, a deactivation. */
function currentRecord(source, milestone) {
  if (typeof source !== 'object' || source === null || !ACTIVATION_SOURCE_BRAND.has(source)) return null
  const r = source.current(milestone)
  return typeof r === 'object' && r !== null && r.milestone === milestone && r.effect === 'activate' && Array.isArray(r.gates) ? r : null
}
const gatesNamed = (record) => record.gates.map((g) => g?.gate)
const sameNames = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x))

function satisfiedAt(gate, source, ceiling) {
  if (gateSatisfied(gate)) return true
  const cls = classOf('gate', gate?.id)
  if (gate?.status !== AWAITING_ACCEPTANCE || !withinCeiling(cls, ceiling)) return false
  const record = currentRecord(source, cls)
  return record !== null && gatesNamed(record).includes(gate.id)
}

/** The rule with an explicit ceiling. ONLY the two functions below (always the real ceiling) and the tests call it: a static test refuses any other caller. */
export function evaluateMilestone(milestone, source, gates, ceiling) {
  const result = (problems, open = []) => Object.freeze({ milestone: MILESTONES.includes(milestone) ? milestone : null, active: problems.length === 0 && open.length === 0, open: Object.freeze(open), problems: Object.freeze(problems) })
  if (!withinCeiling(milestone, ceiling)) return result(['MILESTONE.ABOVE_CEILING'])
  const ids = Array.isArray(gates) ? gates.map((g) => g?.id) : []
  const table = [...tableProblems('gate', ids), ...(new Set(ids).size === ids.length ? [] : ['MILESTONE.DUPLICATE_GATE'])]
  if (table.length) return result(table)
  const problems = []; const open = []
  for (const m of milestonesUpTo(milestone)) {
    const mine = gates.filter((g) => classOf('gate', g.id) === m); const record = currentRecord(source, m)
    if (record === null) problems.push(`MILESTONE.NO_CURRENT_RECORD:${m}`)
    else if (!sameNames(gatesNamed(record), mine.filter((g) => g.status === AWAITING_ACCEPTANCE).map((g) => g.id))) problems.push(`MILESTONE.RECORD_GATES_MISMATCH:${m}`)
    open.push(...mine.filter((g) => !satisfiedAt(g, source, ceiling)).map((g) => g.id))
  }
  return result(problems, open)
}

/** One gate, with the activation record taken into account (the per-port gate checks). */
export const gateSatisfiedUnder = (gate, source = null) => satisfiedAt(gate, source, MILESTONE_CEILING)
/** @returns {{milestone: string|null, active: boolean, open: string[], problems: string[]}} why a milestone is or is not active (displays, refusal texts). */
export const milestoneState = (milestone, source = null, gates = GATES) => evaluateMilestone(milestone, source, gates, MILESTONE_CEILING)
/** THE decision, a plain boolean: an `if` around it can never be true by accident. */
export const milestoneActive = (milestone, source = null, gates = GATES) => milestoneState(milestone, source, gates).active
/** The milestone a live controller needs to exist at all (assembly, launcher, engine). What it may do beyond that is decided again for every single operation (adapter-ports.mjs). */
export const START_MILESTONE = MILESTONES[0]
/** Which milestones are active, in words. */
export const milestoneWords = (source = null) => MILESTONES.map((m) => `milestone ${m.slice(1)} ${milestoneActive(m, source) ? 'ACTIVE' : 'not active'}`).join(', ')
/** The line every page, chat answer and notice starts with (doc 94 §7 test 9): decided when it is written, never a fixed text. Without a source, or without a current record, it says INACTIVE. */
export const activationLabel = (source = null) => (milestoneActive(START_MILESTONE, source) ? `LIVE · Developer Harness V3: ${milestoneWords(source)}` : 'SIMULATED · Developer Harness V3 is INACTIVE')
/** The refusal codes of a milestone state: [] ONLY for an active one, never empty for anything else (a missing or malformed state included). */
export function refusalsOf(state) {
  if (state?.active === true) return []
  const out = [...(state?.open?.length ? [`ACTIVATION.GATES_OPEN:${state.open.length}`] : []), ...(Array.isArray(state?.problems) ? state.problems : [])]
  return out.length ? out : ['ACTIVATION.NOT_ACTIVE']
}
