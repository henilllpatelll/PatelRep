// Tests only: the stand-in for the activation record of an issuer process (issuer-main.mjs `test_admission_module`, which is refused without allow_test_keys and a test- issuer key id). It says "go on" to every operation, as an
// issuer would under a current owner record; the real admission (transports/activation-guard.mjs issuerAdmission) is tested in tests/v4e-service-admission.test.mjs and, as a process without a record, in tests/d34-issuer.test.mjs.
import { admissionOf } from './open-admission.mjs'

export const createAdmission = (_config) => admissionOf(async () => null)
