// Developer Harness V3 (D3.9-R A1 / A5) — module-private BRANDS for the mandatory trust controls. No imports: the live adapter ports (orchestrator/live/**, which may reach no file-system or network module) check that a
// containment switch / an effect gate was constructed by its trusted module without importing that module. A look-alike object is never in these sets.
export const CONTAINMENT_BRAND = new WeakSet()
export const EFFECT_GATE_BRAND = new WeakSet()
/** Milestone activation sources (doc 94 D5): only the module that verified an owner-signed activation record adds one. */
export const ACTIVATION_SOURCE_BRAND = new WeakSet()
/** The activation sources made under the root the OWNER installed (never under a test root). A mark of its own HERE, because the live ports need it and may not import the record module (an import cycle through the policy authority). */
export const INSTALLED_ACTIVATION_BRAND = new WeakSet()
/** Activation record stores (doc 94 D4): only lib/activation-store.mjs, which reads the administrator-only file and keeps the order of the records, adds one. */
export const ACTIVATION_STORE_BRAND = new WeakSet()
/** Admissions of an account service or an issuer (doc 94 D6): only transports/activation-guard.mjs, which asks a verified activation source, adds one (the tests add their own stand-ins from tests/support). */
export const ADMISSION_BRAND = new WeakSet()
