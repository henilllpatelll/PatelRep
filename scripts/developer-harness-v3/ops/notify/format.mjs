// Developer Harness V3 (D3.8) — notification text. PLAIN text only (no parse_mode, so no markup injection), built from an explicit WHITELIST of payload fields per event kind, every value passed
// through safeText. A payload field that is not whitelisted is never shown. No model writes this text; it is a pure function of the outbox row.
import { activationLabel } from '../../orchestrator/milestone-state.mjs'
import { safeText } from '../redact.mjs'

const MAX = 3500
const short = (x) => (typeof x === 'string' && /^[0-9a-f]{40}$/.test(x) ? x.slice(0, 12) : safeText(x, 80))
const F = {
  delivery_status: ['pr_number', 'candidate_sha', 'merge_commit_sha', 'method', 'release_id', 'version', 'target_sha', 'decision', 'code', 'strategy', 'failure_class', 'restored_version', 'corrective_task', 'action', 'cause', 'scope'],
  completion: ['outcome', 'release_id', 'version'],
  genuine_blocker: ['reason', 'scope', 'waiting_tasks', 'head_sha', 'lease_id'],
  production_incident: ['release_id', 'code', 'state'],
  technical_suspension: ['disposition', 'epoch', 'automatic_resume_at'],
  maintenance_alert: ['job', 'code', 'state', 'opens', 'reopens', 'last_code'],
  owner_decision: ['action', 'task_id', 'result'],
  handoff_ready: ['head_sha'],
}
const shortTime = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : null)

/** @param {{row:{outbox_id:number,kind:string,task_id:string|null,payload:object}, cls:{label:string,severity:string}, groupCount?:number, resend?:boolean, label?:string}} i `label` = activationLabel(source) of the sender; missing = inactive @returns {string} */
export function formatNotification({ row, cls, groupCount = 1, resend = false, label = activationLabel() }) {
  const p = row.payload ?? {}; const lines = []
  lines.push(`PatelRep engineering — ${cls.label}`, `[${label}]`)
  if (row.task_id) lines.push(`task: ${safeText(row.task_id, 80)}`)
  for (const k of F[row.kind] ?? []) {
    if (p[k] === undefined || p[k] === null || typeof p[k] === 'object') continue
    lines.push(`${k}: ${k === 'automatic_resume_at' ? shortTime(p[k]) : short(p[k])}`)
  }
  if (Array.isArray(p.codes) && p.codes.length) lines.push(`codes: ${p.codes.slice(0, 5).map((c) => safeText(c, 70)).join(', ')}`)
  if (row.kind === 'genuine_blocker') {
    if (p.owner_step) lines.push(`what to do: ${safeText(p.owner_step, 400)}`)
    else lines.push('what to do: the task is blocked until you decide; see the dashboard for the exact, signed decision request (a Telegram reply alone cannot unblock it).')
    if (p.why_not_automatic) lines.push(`why not automatic: ${safeText(p.why_not_automatic, 300)}`)
  }
  if (row.kind === 'technical_suspension') {
    lines.push(p.owner_permission_required === false ? 'No owner permission is needed.' : '')
    if (p.how_to_resume) lines.push(safeText(p.how_to_resume, 300))
    if (Array.isArray(p.diagnostics?.codes) && p.diagnostics.codes.length) lines.push(`codes: ${p.diagnostics.codes.slice(0, 5).map((c) => safeText(c, 70)).join(', ')}`)
  }
  if (row.kind === 'maintenance_alert' && p.job === 'telegram_inbound') lines.push(p.state === 'recovered' ? `Command polling works again${Number(p.reopens) > 0 ? ` (this incident reopened ${Number(p.reopens)} time(s) before settling)` : ''}.` : `${Number(p.reopens) > 0 ? `Still failing: command polling recovered and failed again ${Number(p.reopens)} time(s) in this incident. ` : ''}Commands you send to this bot are NOT being received right now (notices may still arrive). See /health or the dashboard; no task, release or approval is affected by this message.`)
  if (row.kind === 'delivery_status' && p.milestone === 'effect_unresolved') lines.push('retry: NEVER until trusted reconciliation proves the effect absent')
  if (groupCount > 1) lines.push(`(+${groupCount - 1} similar event${groupCount > 2 ? 's' : ''} consolidated into this message)`)
  if (resend) lines.push('(re-sent: the first copy may also have arrived — delivery could not be confirmed)')
  if (row.task_id) lines.push(`details: /task ${safeText(row.task_id, 80)}`)
  lines.push(`#ev${row.outbox_id}`)
  const text = lines.filter((l) => l !== '').join('\n')
  return text.length > MAX ? `${text.slice(0, MAX - 1)}…` : text
}

// FIXED vocabulary for the safe fallback after a permanent HTTP 400 (C-H1): nothing from the payload, nothing task-specific — only a constant kind label, the event id and a pointer to the dashboard.
const KIND_LABEL = Object.freeze({ completion: 'task completed', genuine_blocker: 'owner decision required', handoff_ready: 'handoff ready', production_incident: 'production incident', technical_suspension: 'automatic recovery exhausted',
  maintenance_alert: 'maintenance needs attention', owner_decision: 'owner decision recorded', delivery_status: 'delivery status' })
/** The minimal notice (fallback_level 1): constant text + event id + kind label. It cannot be rejected for its CONTENT and cannot carry a credential-shaped value. */
export function formatMinimalNotice({ row, label = activationLabel() }) {
  const what = Object.hasOwn(KIND_LABEL, row.kind) ? KIND_LABEL[row.kind] : 'event'
  return [`PatelRep engineering — ${what}`, `[${label}]`, 'The full message could not be delivered here. See the dashboard for the details and the required action.', `#ev${row.outbox_id}`].join('\n')
}
