// Developer Harness V3 (V3 activation, Track C) — TRUSTED WORKER ADMISSION. Before the first session of every stage the live engine adapters ask the worker supervisor (worker_lifecycle.worker_attestation, a READ)
// for the attestation of the worker that will run it, and admit the worker only when it equals the OWNER PIN field by field. The pin is owner data (it belongs to the signed policy / the D3.9-G isolation acceptance:
// G-WORKER-ACCOUNT, G-FULL-WORKER, G-EGRESS-FIREWALL, G-ATTESTATION, REM-OD-1 managed settings); nothing here supplies one, and an absent pin is a refusal. A pin marked "not attested" (lib/worker-not-attested.mjs) has a valid shape, so its policy loads, but it admits no worker. Pure: no I/O.
//
// What it proves and what it does not: it proves the supervisor REPORTS the pinned account, image, isolation acceptance, egress policy, CLI version and managed-settings digest, freshly. It does not by itself prove the
// report is true — that is the isolation acceptance's job (a current `verify-isolation` run on the exact closure, doc 15) and the worker account's ACLs. A mismatch is an INCIDENT for the recovery supervisor, never a retry.
import { notAttestedFields } from '../../lib/worker-not-attested.mjs'

const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
/** Pinned fields: each must be present in the pin and equal in the attestation. */
export const WORKER_PIN_FIELDS = Object.freeze(['worker_account_sid', 'image_sha256', 'isolation_acceptance_sha256', 'egress_policy_sha256', 'managed_settings_sha256', 'native_job_helper_sha256', 'cli_version', 'setting_sources', 'strict_mcp_config'])
const ATTESTATION_FIELDS = Object.freeze([...WORKER_PIN_FIELDS, 'vm_instance_id', 'attested_at'])
export const ADMISSION_DEFAULTS = Object.freeze({ maxAttestationAgeMs: 10 * 60_000, maxClockSkewMs: 60_000 })

/** @returns {string|null} a pin-shape problem */
export function workerPinProblem(pin) {
  if (!plain(pin)) return 'WORKER.PIN_MISSING'
  const keys = Object.keys(pin).sort(); if (keys.join() !== [...WORKER_PIN_FIELDS].sort().join()) return 'WORKER.PIN_MALFORMED'
  if (!/^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/.test(pin.worker_account_sid)) return 'WORKER.PIN_MALFORMED'
  for (const k of ['image_sha256', 'isolation_acceptance_sha256', 'egress_policy_sha256', 'managed_settings_sha256', 'native_job_helper_sha256']) if (!/^[0-9a-f]{64}$/.test(pin[k] ?? '')) return 'WORKER.PIN_MALFORMED'
  if (!/^\d+\.\d+\.\d+$/.test(pin.cli_version ?? '')) return 'WORKER.PIN_MALFORMED'
  if (pin.setting_sources !== '' || pin.strict_mcp_config !== true) return 'WORKER.PIN_NOT_ISOLATED' // doc 63: `--setting-sources ""` and strict MCP are part of the isolation contract, never pinnable away
  return null
}

/**
 * @param {unknown} att  the supervisor's attestation  @param {object} pin  the owner pin  @param {{now:number, maxAttestationAgeMs?:number, maxClockSkewMs?:number, previousInstance?:string|null}} o
 * @returns {{ok:true, vm_instance_id:string}|{ok:false, code:string, field?:string}}
 */
export function evaluateWorkerAttestation(att, pin, { now, maxAttestationAgeMs = ADMISSION_DEFAULTS.maxAttestationAgeMs, maxClockSkewMs = ADMISSION_DEFAULTS.maxClockSkewMs } = {}) {
  const pp = workerPinProblem(pin); if (pp) return { ok: false, code: pp }
  const open = notAttestedFields(pin); if (open.length) return { ok: false, code: 'WORKER.PIN_NOT_ATTESTED', field: open[0] } // before the report is read: an equal report changes nothing
  if (!plain(att)) return { ok: false, code: 'WORKER.ATTESTATION_MALFORMED' }
  const keys = Object.keys(att).sort(); if (keys.join() !== [...ATTESTATION_FIELDS].sort().join()) return { ok: false, code: 'WORKER.ATTESTATION_MALFORMED' }
  for (const f of WORKER_PIN_FIELDS) if (att[f] !== pin[f]) return { ok: false, code: 'WORKER.ATTESTATION_MISMATCH', field: f }
  if (typeof att.vm_instance_id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(att.vm_instance_id)) return { ok: false, code: 'WORKER.ATTESTATION_MALFORMED' }
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(att.attested_at)) return { ok: false, code: 'WORKER.ATTESTATION_MALFORMED' }
  if (att.attested_at > now + maxClockSkewMs) return { ok: false, code: 'WORKER.ATTESTATION_FROM_FUTURE' }
  if (now - att.attested_at > maxAttestationAgeMs) return { ok: false, code: 'WORKER.ATTESTATION_STALE' }
  return { ok: true, vm_instance_id: att.vm_instance_id }
}
