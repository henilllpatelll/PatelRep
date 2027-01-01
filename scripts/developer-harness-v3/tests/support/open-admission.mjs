// Tests only: the activation answer of an account service whose milestone is active. The real one (transports/activation-guard.mjs) needs an owner-signed record; its own tests are in tests/v4e-service-admission.test.mjs.
// A stand-in must carry the brand of the admissions (a service and an issuer server accept no other object); besides activation-guard.mjs only the tests add to it.
import { ADMISSION_BRAND } from '../../orchestrator/effects/brands.mjs'

/** A branded stand-in with the given `check` (a service: check(port, op); an issuer: check(op)). */
export const admissionOf = (check) => { const a = Object.freeze({ check }); ADMISSION_BRAND.add(a); return a }
export const OPEN = admissionOf(async () => null)
