// Developer Harness V3 (Milestone 1 package 1, doc 94 D6) — the DeliveryIssuer of the SIMULATION. The real class refuses every operation, evidence type and document above MILESTONE_CEILING; the simulated worlds
// exercise merge, release and recovery as well, so they bring their own ceiling here. Everything else is the reviewed class, unchanged. Nothing outside orchestrator/sim and the tests may name this module
// (static test: tests/v4e-service-admission.test.mjs); the reader account builds the real class through issuer/independent-issuer.mjs.
import { DeliveryIssuer } from '../issuer/delivery-issuer.mjs'

export class SimulatedDeliveryIssuer extends DeliveryIssuer {
  ceilingFor() { return 'M3' }
}
