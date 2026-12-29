// D3.6 FORMAL CLOSURE — test fixture (NOT an authority: the register in orchestrator/activation-gates.mjs is the only source of gate status; this file approves nothing).
// It pins (1) the owner-approved closed set and the record each closure must cite (docs/developer-harness-v3/77-d36-formal-closure-record.md), and (2) the HISTORICAL pre-closure
// register at trusted main b9d6abb4db8b9538ff93e9b7bbc1aaaffdec07f0 (activation-gates.mjs LF sha256 eb493775667163655eaeb9deb5d8eb8cdf3a0a1405ab712db421c6d8309675f4) as one canonical
// digest per entry, so a test can prove that every gate outside the approved set is byte-for-byte the historical entry and that an approved gate changed ONLY its status and closure.
// WORKER-GATE CLOSURE (docs/developer-harness-v3/79-worker-gates-closure-record.md) adds a SECOND approved closed set (G-FULL-WORKER, G-EGRESS-FIREWALL, closed from `open`); the
// historical register below is unchanged, and CLOSURE_SETS / APPROVED_CLOSED (end of file) are the complete approved closed set the tests compare the register with.
import { digestOf } from '../lib/canonical.mjs'

export const D36_CLOSURE_RECORD = 'docs/developer-harness-v3/77-d36-formal-closure-record.md'
export const D36_TRUSTED_MAIN = 'b9d6abb4db8b9538ff93e9b7bbc1aaaffdec07f0'
/** The owner-approved closed set, in register order (doc 77 §4). */
export const D36_CLOSED = Object.freeze(['G-V3-CI', 'G-V2-PROVENANCE-FETCH', 'G-TRUSTED-GIT', 'G-TECH-SUSPENSION-STATE', 'G-LIFECYCLE-P6'])
/** Designated by doc 39 §2 step 6 but NOT closed by the D3.6 formal closure (doc 77 §4.6): it stays `prepared`. */
export const D36_RETAINED_PREPARED = Object.freeze(['G-DELIVERY-AUTHORITY'])
/** The record section each closure must cite. */
export const D36_SECTIONS = Object.freeze({ 'G-V3-CI': '§4.1', 'G-V2-PROVENANCE-FETCH': '§4.2', 'G-TRUSTED-GIT': '§4.3', 'G-LIFECYCLE-P6': '§4.4', 'G-TECH-SUSPENSION-STATE': '§4.5' })
/** Exactly the residuals each closure keeps OPEN (a closure never closes them). */
export const D36_RESIDUALS = Object.freeze({ 'G-V3-CI': ['R-34', 'R-38'], 'G-V2-PROVENANCE-FETCH': ['PIN-RETRIEVAL'], 'G-TRUSTED-GIT': ['R-43', 'SAME-USER-PLANTING'], 'G-LIFECYCLE-P6': ['R-33', 'G-OWNER-ACTION-EVIDENCE'], 'G-TECH-SUSPENSION-STATE': [] })
/** Live evidence identifiers each closure must name (the binding to the verified post-merge run on trusted main). */
export const D36_EVIDENCE_IDS = Object.freeze({ 'G-V3-CI': ['48931890724', '150495916581', '17358515', 'PR #258', 'PR #289'], 'G-V2-PROVENANCE-FETCH': ['150495916581', '9f08bd085885c31dec457a9ef6586daae4137b3f files=185', 'PR #258'],
  'G-TRUSTED-GIT': ['PR #258', 'PT-0004', 'PR #291', '150495916581'], 'G-LIFECYCLE-P6': ['PR #258', 'PT-0004', '150495916581'], 'G-TECH-SUSPENSION-STATE': ['PR #258', 'PT-0004', '150495916581'] })

/** The pre-closure register at trusted main: [id, status, canonical digest of the entry, canonical digest of the entry without its status]. */
export const HISTORICAL_REGISTER = Object.freeze({
  trusted_main: D36_TRUSTED_MAIN, file_lf_sha256: 'eb493775667163655eaeb9deb5d8eb8cdf3a0a1405ab712db421c6d8309675f4', ids_digest: '58120f531fcaa23e28cd66a21b80b90487298924ce374a9da6379454d76d31a5',
  rows: Object.freeze([
  ['G-WORKER-ACCOUNT', 'open', 'c9220dc7bd57f551870a770700bc3d9e9da04092aafada9c23f99e4013029575', '158402c528783b2dc07ab9e2fd276925f99187b47818575f85bb64d3b50ab500'],
  ['G-FULL-WORKER', 'open', '9259383bd2e3acadc936ac0dd03fceba58f3c91179f5c8c657d91b31a5d3ea05', '0262ee2dedf516a323972cf646590e163f7faee81b55f54ae56c4dc15cfce07f'],
  ['G-CRED-ISOLATION', 'open', '2f134148407a5ce7af8f292fc4749644269b36260fd06023c549a7372921fab7', 'c2469adaffdb61b4b111d926b624849350ad71ca4b74e82b3d4c9a7be3e59818'],
  ['G-EGRESS-FIREWALL', 'open', 'ffcab56a63f713ac4b4a4c87f2a8f1c9ca679cd1ac275a8a66b6ef56974c1df0', 'b79d56e35334f87ee17cb174a3887c499aab758f81c7649136f7bcea7cd38837'],
  ['G-PROVIDER-AUTH', 'open', 'c5f1c018de5b20cd0031494153d2ba1860af7b8d2e134f3983458dbe628a549c', 'f079426d3dda530fa52905434b7d6914d30b0d05ef8917d09cf9c4c37bb0a180'],
  ['G-OWNER-AUTH', 'open', 'dd3d2c9e48270d39b726e995dfc5084c7d55ce4dfc01a085255335bb0402fe61', 'f890aa992bd1bf9b0750822c28aa21171737c07223fd52433942fcd067d3a0df'],
  ['G-EXTRA-USAGE', 'open', '0353fde257ead56b4535f6d4bdbffd2d5b42d066d966edb32fe7688ce995d2b7', '7d23deaa8e9e1c436a76f84735484cba3f9b51c46beed7f294b9918c8c57e383'],
  ['G-ISSUER-KEYS', 'prepared', '5c03c2132da4049212371e4e2cd81aee17a13d8f373ae478a2263b166f0a72c8', '6e2e5dff439c80d3fe4a45b591991232a388c30e71a6099b5223ed2dc09150ca'],
  ['G-ISSUER-ACCOUNTS', 'prepared', 'ef895a90eb1ebeba7ad9f7189d747d6275221d685cc8e5d426099ec00e0591e0', 'e37d595836799e16c41a56d2b20b82cb58715beb14c82467735659e7bf2e3f89'],
  ['G-ISSUER-INDEPENDENT-FACTS', 'open', '492daa478ec9d4b6decbd6465ee27990c8c3b4150168c8cf3490ad57bccdf585', '235fc7398949d85ca2740c389ce9a867fb30fe80b0532c1fc03a568fa09b3787'],
  ['G-ATTESTATION', 'prepared', '9ffdc4eb35a6619eb6afc777ba5d82b38a6b708dc58ea841c2b875f381b41b23', 'faa7faed3edd4c716de30c6966e19a1125029cdef43576b79701520d263c3f68'],
  ['G-V3-CI', 'prepared', '29b3adebccc71c4cf2af98d8bae34117e2740b4afd6cb2ee0ec51b477d5025b5', '7b26149fec3587aefc11bef9958dc6bf438c01ad8f2d91e1e62ce2e86f9cfa12'],
  ['G-NEIGHBOR-TEST', 'open', '287b743a6c7c0689f22147d5dda387f969b3ea6d5a8aa29d7e70e91c5f68c5e2', '199defc034dd849542bfaab9ccf77ed29c7dca32d751842925bdac3495218039'],
  ['G-RESIDUALS', 'open', 'a764169e4ca573efb72e938fa292c3a26daf1e173e75a95125376a3b0a616aef', 'f914e5c329ec576fd75ba9fedf9d7713ef1cba7d81fac6650039bfbf2b8aaa47'],
  ['G-D33-FOLLOWUPS', 'open', '1005fd273d7ef8be02e4a6db5b0e159684c349d3999c0e5fbd2cbeca75bd9280', 'ecbc0399810466a89af92729ec0f84a0bafc6dba53f86b3778f9e92094ff50ee'],
  ['G-V2-PROVENANCE-FETCH', 'prepared', 'c7432c544fae13b2b36d1ed602b3ed0f2f4323ec068bd1a511dda6b3a312e8b6', 'ecdf51c47054723f26e5a622b63b9379d397a72e898da43bc5760be6a7e47615'],
  ['G-TRUSTED-GIT', 'prepared', '1a38706ec798b23604f4b51c3da208e54355cd414bdf945325fb95ed0f3183ea', '9405e0564600413ef71e63aeb1bef8e09d27b645a8b163e5f5a0daf7906200fd'],
  ['G-CLI-EFFORT', 'open', 'd7bbd1353f84813148e919994a6d3eae58e718a371dc51f62021ecac3c266718', 'c394cecb13ca5dcc3cca4046403e86d402c191e7f33a44ffe3fa66d48fc3e744'],
  ['G-TECH-SUSPENSION-STATE', 'prepared', '57ea6bdade23455bc6bd30f5bdc87b4707e1f880a7f2c3176dd0b30bdf8e94ac', '2b56f2bf57357163a79e147dfc3cd061ed444f04700addca786cbd199a56aad8'],
  ['G-UNATTENDED-LONG-WAIT', 'open', '440a47a2c244823ef272d5492e9365df32183ad95e337911897a4faa319007ea', '6eba170c1694f459ff2e224e86227da4c30e0f408f62771504c6487bcce4d089'],
  ['G-INTENT-EVALUATOR', 'open', '0f2cc1f283fc18c625b5a0ad98b6357409e6261680f41ecf05add156e43b2403', '3b06ab3c1b38e3769b9217e974e1f2577f60816a8e287da49cd7e3add8dd20b2'],
  ['G-LIVE-ADAPTER', 'open', 'bfe46561f83cfbd8e82582a9c3fb4099852faa6a9824aaa5aa066211bb0b4c43', 'c5a4f1d7ce512760f6f92ad24848a90cdd7fd1239fa2d029618d821f263d69c9'],
  ['G-LIFECYCLE-P6', 'prepared', '59c4f0eb3721b3631deebeb5a69e67484374beeb6cb1a4b9558cbe23bd1eeb42', 'a93353eed70be124982df620e40788383836d86f4bc31c6379ffa0db957d99b5'],
  ['G-OWNER-ACTION-EVIDENCE', 'open', 'e4ae4d2f92f6ea58244c28f503601cde0e3ba9aedd4250aa8a15e2b0d7a5df70', 'ec12dad72e1ea6e489b6ca452010fbda6977bda15d54f64ae77b73e164bf7b71'],
  ['G-LEDGER-FRESHNESS-WITNESS', 'open', 'b95ab6715a745f160f32c80cf2faa532ba1c354aea0c087c0a4b8d540c09235f', '22d42c383057d02cbd903d9dac5c655da2463f77998bcfe7942d4f8645c7d3fb'],
  ['G-PARALLEL-REASONING', 'open', '5750abd52f9a21439729d7f69b6912dc975a1d99e65471da55bd5b6970804012', '02f56b86adb27bf9a727497cf2af938d15056b4f51fc67147984c1b08ae5a99b'],
  ['G-LIVE-RECOVERY-ADAPTERS', 'open', '6f2767841eadaadbf59ee582587c4f92fc1e026ca69380bb13f4c0349f9e851d', 'd11bcc04e9a2aef5c4d14ddac6d380e09052232a8dd42d8496e5673d34bbfe98'],
  ['G-DELIVERY-AUTHORITY', 'prepared', '9bbc69b495736c544f7d1ad775562914f4cdac31d98ad63301f7313d94c2dbb1', '4a49fab4b746847202512a85590b93bfe1a065f1104d1e29e5c1fa078b9cfa8d'],
  ['G-REMOTE-READER', 'open', '9a2bb74edc298b1539a25b56504eb9a74997901a119fe288d317afc943246c45', '9fd964bf9a9f8f6e594ce1e2d5639dd88f444039199ecc90793041c7a9d19f34'],
  ['G-PUBLISHER-CREDENTIAL', 'open', '01425af90b49adfba29e0cf5db77e2bab2df2959eac48fa528d0c020f5976c92', '378456a7ff9e1f1d050a1498c01dd526f1e25c6cda7a621c8849c30f7a47c237'],
  ['G-MERGE-RELEASE-AUTHORITY', 'prepared', '763ceebef796ff72c8bc69acac39bfe8a366aaddeb8c0b00469746ccc9f53bbc', '0ff79c14b403edcc4a4a79e4b33bf2ef75cf084745899e56c35cc4c951729735'],
  ['G-LIFECYCLE-P9', 'prepared', '5d668ca9b3e19debb3b2bf7ca7b8ebb12a6274ae775a2789cec8b98537b548ac', '6924f11f5c8e1e86593067cb8c81ca3fba0b06f4eda5d5aef5d3804a9d5d8d01'],
  ['G-RELEASE-WORKFLOW-V3-MODE', 'open', 'f39dd0733eab1afd8401c94064b3f4b07d5291f1ba0295625676e0f343df1f44', 'd126ca924299e3e1ce1a4b6bea223a93adbe5a1702c2ed34d608530e46139a3f'],
  ['G-MERGER-CREDENTIAL', 'open', '5a05cb920f5c15e2811e237a1c92127f7bab3a1731c5d62f0310e72b927fc26f', '3cc12e3e4ebe1e2cb997803cf80e0ea23751bcb21e1be3d6873aa61a82c5defc'],
  ['G-RELEASER-CREDENTIAL', 'open', 'cb262fed1554488a6726c4011dc5f696cbc43e475b2621ab32c70d5accd24c1f', 'd6dfa925155a81de8d9a36c1d924a28f4e31ac342c7e5248bb6936c8dab80b2b'],
  ['G-RECOVERY-CREDENTIAL', 'open', '91427a5336b70dddf6a0f681c05ddc1875eb62f5fe5f3f78ac63e2f366afc82b', 'd4c2b57b8351efc8cb3872379a276c92285103fc1d26636e69deeb85d22a57e5'],
  ['G-PRODUCTION-READER', 'open', '6e74e786aa5235d0935efc52d614b9953e4a0fbb43be325cb989c2e66e4fb67f', '53eb9ca21590fb1dd466e6c0dd4ec81f10f6e19068081a1b05fabe5e311e9e0b'],
  ['G-CONTROLLER-EXCLUSION', 'open', '41e79f3e2ccdfc71581400ac162031cd414e26299001361efeda754470187424', '5b2d162d22529275a39b2906acec201cda34deea97dfb4adb5f7d07f7d8207f7'],
  ['G-DERIVED-TASK-AUTHORITY', 'open', 'a0130fc3c035b9e0e6960e6b29a713b915571d77c158f511ed039755fad9f5e0', '8da5a355acab30ffc7fa858a1b978ba5a27492f6c640d5d3783f2ac8504c9e6d'],
  ['G-MERGE-STRATEGY-VERIFIED', 'open', '68d405b33503f387370fc89d8c891ff68c243b790cf8feb31301ffaca603430e', '51915b9e2d1526b9722d519410b20c26d9044b3e2b1ebf041b32a21432ca39fc'],
  ['G-OWNER-SIGNER-IDENTITY', 'open', '5f91523a7bfcc219825a5f25a8d2fb920a68e50fbeddb08e13168c0cccb98b4f', 'e17ce4f7c2867e68e06333863e6db2f3577ba739d5884b74c5c19e54cb593b63'],
  ['G-TELEGRAM-LIVE', 'open', '8bfd2106a809edf8f3f25a49ce1ba33ee9729bf541538ea118dddcfcb57ee14c', '8d4a92bb4468af8b3b85d85578716b223b814219e486ae75ad107d0bf3b8cee6'],
  ['G-BYPASS-ACTIVATION', 'open', '538b5dbb600ca3aade94a94fd72043049a1762a872eb52468b00e74ce5536bc7', 'f2458a479a292b116a261521d6d5f1144ea8d73db8778ed330e9396a328f24ff'],
  ].map((r) => Object.freeze(r))),
})

/**
 * V3 activation Gamma E-7: reviewed TEXT-ONLY amendments of UNCLOSED gates after the D3.6 closure (AC-7 notifier custody, AC-8 per-account root). Each names its record, the ONE field that changed, the
 * historical value (so a test restores it and re-checks the pinned historical digest byte for byte) and the exact amended value. Status, every other field and the closed set are unchanged; nothing here closes,
 * opens or approves a gate.
 */
export const POST_CLOSURE_TEXT_AMENDMENTS = Object.freeze({
  'G-WORKER-ACCOUNT': Object.freeze({ record: 'docs/developer-harness-v3/63-d39-trusted-execution-live-adapters-and-operations.md §1 (AC-8)', field: 'owner_step',
    historical: 'create `dh3-worker`, grant it only %LOCALAPPDATA%\\PatelRep\\dh3\\workers, launch the supervisor through a scheduled task as that user',
    amended: 'create `dh3-worker`; its D3.3 root is %LOCALAPPDATA%\\PatelRep\\dh3 resolved in ITS OWN profile (infra/layout.mjs, bin/dh3.mjs) and it owns that whole root (runtime/QEMU, images, workers, state, evidence) and nothing of another account; launch the supervisor through a scheduled task as that user' }),
  'G-TELEGRAM-LIVE': Object.freeze({ record: 'docs/developer-harness-v3/63-d39-trusted-execution-live-adapters-and-operations.md §1, §8 (AC-7)', field: 'owner_step',
    historical: 'owner creates the bot, supplies the token to the controller account only, records the numeric owner id, approves the single outbound host, then a live acceptance run',
    amended: 'owner creates the bot, puts the token ONLY in the key file of the `dh3-notifier` account (never the controller, which holds only the `notifier` scope token (orchestrator/live/custody.mjs)), records the numeric owner id in that account\'s configuration, approves the single outbound host api.telegram.org:443 for `dh3-notifier` only, then a live acceptance run' }),
  // Gamma C-9 (AC-7 / AC-8 with E-4 / E-5): the issuer custody classes and the pending protected ACL change
  'G-ISSUER-ACCOUNTS': Object.freeze({ record: 'docs/developer-harness-v3/63-d39-trusted-execution-live-adapters-and-operations.md §1, §13 (C-9; Track 1 PR-2; doc 84 §6)', field: 'owner_step',
    historical: 'create per-role accounts, apply aclPlan(), run each issuer as its own account, verify with icacls',
    amended: 'create the issuer accounts of orchestrator/live/custody.mjs ISSUER_CUSTODY_ROLES (eight custody classes, one account each: dh3-iss-tests, dh3-iss-review, dh3-iss-security, dh3-iss-generation, dh3-iss-restore, dh3-iss-revocation, dh3-iss-ingress, dh3-iss-publication; delivery verification stays with dh3-reader); for each, the owner creates its key directory and applies key-custody.mjs aclPlan phase prepare (Administrators own it, that account may write, the controller is denied), the account generates its own key there (ops/custody/issuer-keygen.mjs), then phase seal (that account keeps read only, Administrators own every file, the controller stays denied); aclPlan grants the controller nothing and refuses an IPC directory (protected proposal P14, integrated, PR #325); follow the aclPlan steps in order (ops/custody/issuer-keygen.mjs plan), stop at any check STOP, stop every process of the issuer account before the seal, and first confirm on the host that icacls /L acts on a junction or link itself, not its target (P14 review conditions C2, C4); run each issuer as its own account behind the policy-pinned native pipe helper (no shared IPC secret); verify with icacls; doc 81 §5 C-3: the accounts record binds each role to its account class in the loader, or the live assembly refuses unknown roles' }),
  // Track 1 PR-1 / PR-2 (protected proposal P14, register text fix; statuses unchanged): eight custody classes, the P14 ACL phases and tools, and the integrated D3.9 chain / implemented P10 wording
  'G-ISSUER-KEYS': Object.freeze({ record: 'docs/developer-harness-v3/63-d39-trusted-execution-live-adapters-and-operations.md §1, §9, §13 (Track 1 PR-2; doc 84 §6; doc 86 §5.3)', field: 'owner_step',
    historical: 'owner root-of-trust ceremony (04), real keys, pinned policy revision',
    amended: 'owner root-of-trust ceremony (04) with the P14 tools (integrated, PR #325): the owner policy tool policy-cli.mjs root-keygen on the separate signing device; install owner-root.json as administrator at %ProgramFiles%\\PatelRep\\dh3-trust\\owner-root.json and check its fingerprint; per issuer account: key-custody.mjs aclPlan phase prepare (elevated), ops/custody/issuer-keygen.mjs run AS that account, phase seal (elevated); build the bundle with infra/policy-bundle.mjs (doc 86 §4.4) and sign it with policy-cli.mjs sign-policy (expiry at most 30 days); give each consumer the envelope and its bootstrap {revision, sequence, root_fingerprint}; the first signed policy also meets doc 81 §5 C-4 (it names restore_admission_authority and revocation_authority, every revocation key is a different key, limits.evidence_clock_skew_seconds is at most 300)' }),
  'G-MERGE-RELEASE-AUTHORITY': Object.freeze({ record: 'docs/developer-harness-v3/63-d39-trusted-execution-live-adapters-and-operations.md §1, §9, §13 (Track 1 PR-2)', field: 'owner_step',
    historical: 'apply P8 through the owner-only authority change, re-run the D3.2 suites in place (incl. sec #2), re-pin the policy bootstrap and the dh3 closure',
    amended: 'P8v2 (which supersedes P8) is integrated in the D3.9 chain (doc 76, PR #291, with the owner re-pin); what remains is activation: the merge, release and recovery actions stay inactive until a signed live policy activates them, after G-MERGER-CREDENTIAL, G-RELEASER-CREDENTIAL, G-RECOVERY-CREDENTIAL and G-PRODUCTION-READER' }),
  'G-RELEASE-WORKFLOW-V3-MODE': Object.freeze({ record: 'docs/developer-harness-v3/63-d39-trusted-execution-live-adapters-and-operations.md §1, §9, §13 (Track 1 PR-2)', field: 'owner_step',
    historical: 'a human-reviewed control-plane PR implementing P10 with workflow contract tests; environment approvals unchanged unless a separate ceremony decides otherwise',
    amended: 'P10 is implemented in .github/workflows/production-release.yml and production-rollback.yml (V3 request mode, PR #297); what remains: the V3 releaser and recovery credentials (G-RELEASER-CREDENTIAL, G-RECOVERY-CREDENTIAL); environment approvals unchanged unless a separate ceremony decides otherwise; closing this gate is a separate owner closure decision' }),
  'G-OWNER-SIGNER-IDENTITY': Object.freeze({ record: 'docs/developer-harness-v3/63-d39-trusted-execution-live-adapters-and-operations.md §1, §9, §13 (Track 1 PR-2)', field: 'owner_step',
    historical: 'owner key generation on a separate device, registration through the root-of-trust ceremony, review and application of P11',
    amended: 'P11 is integrated in the D3.9 chain (doc 76, PR #291); what remains: owner key generation on a separate device and its registration as identity owner in the signed live policy through the root-of-trust ceremony (policy-cli.mjs sign-policy, P14)' }),
  // Owner risk decisions of 2026-12-24 (doc 84 §6): stale owner steps corrected to the integrated code, and the doc 81 conditions attached to the gate that must dispose of them (statuses unchanged)
  'G-DELIVERY-AUTHORITY': Object.freeze({ record: 'docs/developer-harness-v3/85-pre-signing-batch-and-no-release-gate-closure-record.md §5.2', field: 'owner_step', // before: doc 84 §6
    historical: 'apply P7 through the owner-only authority change, re-pin the policy bootstrap and the dh3 closure; activation is still a separate ceremony',
    amended: 'P7 (PR #258), R31r1 (doc 76, PR #291) and P16 (doc 85 §4.3) are integrated with the owner dh3 re-pin; items 2 and 3 of doc 77 §4.6 are done (the R-57 coverage review and the semantic security review of R31r1, doc 85 §3); what remains is item 1, the policy-bootstrap pin, which only the owner root-of-trust ceremony can create (G-ISSUER-KEYS); activation is still a separate ceremony' }),
  'G-OWNER-ACTION-EVIDENCE': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'add an owner-decision evidence type and issuer (authority contract, root of trust) and require it for every owner_action_id',
    amended: 'the owner_decision evidence type (P7) and the owner identity (P11) are integrated in the authority contract, and a controller ledger denies every owner_action_id until a verifier is installed; what remains: the real owner key in the signed live policy (G-OWNER-SIGNER-IDENTITY), a live channel that carries signed owner decisions, and an independent review of the live configuration' }),
  'G-PUBLISHER-CREDENTIAL': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'owner decision on the GitHub App permissions and token custody for V3 delivery',
    amended: 'decided 2026-12-20 (doc 81 §7): one GitHub App per role, its private key only in the dh3-publisher account, installation token permissions exactly transports/github/app-token.mjs ROLE_TOKEN_PERMISSIONS.publisher; what remains: the owner creates and installs that App and places its key in that account; the staging dispatch transport is deliberately not written (transports/github/broker-handlers.mjs refuses dispatch_staging) and must be authored and reviewed by a human' }),
  'G-MERGER-CREDENTIAL': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'owner decision on App permissions and custody',
    amended: 'decided 2026-12-20 (doc 81 §7): one GitHub App per role, its private key only in the dh3-merger account, installation token permissions exactly transports/github/app-token.mjs ROLE_TOKEN_PERMISSIONS.merge; what remains: the owner creates and installs that App and places its key in that account; its broker starts only with the signed live policy it verifies merge evidence under (doc 84 §5)' }),
  'G-RELEASER-CREDENTIAL': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'owner decision with P10',
    amended: 'decided 2026-12-20 (doc 81 §7): one GitHub App per role, its private key only in the dh3-releaser account, installation token permissions exactly transports/github/app-token.mjs ROLE_TOKEN_PERMISSIONS.production_release; what remains: the owner creates and installs that App and places its key in that account; the production dispatch transport is deliberately not written (transports/github/broker-handlers.mjs refuses dispatch_workflow) and must be authored and reviewed by a human; and the doc 81 §5 C-1 owner decision before production_release is activated' }),
  'G-RECOVERY-CREDENTIAL': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'owner decision with P10',
    amended: 'decided 2026-12-20 (doc 81 §7): one GitHub App per role, its private key only in the dh3-recovery account, installation token permissions exactly transports/github/app-token.mjs ROLE_TOKEN_PERMISSIONS.production_recovery; what remains: the owner creates and installs that App and places its key in that account; the production dispatch transport is deliberately not written (transports/github/broker-handlers.mjs refuses dispatch_workflow) and must be authored and reviewed by a human; and the doc 81 §5 C-1 owner decision before production_recovery is activated' }),
  'G-DERIVED-TASK-AUTHORITY': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'owner decision, recorded in the authority contract (root of trust)',
    amended: 'decided 2026-12-20 (doc 81 §7): off for first activation; what remains: the first signed live policy carries live_authority.derived_tasks.enabled = false, and closing this gate is a separate owner closure decision with its own record; revisit after real releases' }),
  'G-CONTROLLER-EXCLUSION': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'kernel-lifetime exclusive handle (doc 30 R-23) and proof the previous holder is gone',
    amended: 'the native exclusion helper and the policy-bound exclusion are implemented (orchestrator/exclusion/trusted-exclusion.mjs) and the helper was exercised on the host as dh3-controller (2026-12-22); what remains (doc 82 §7): the helper pinned by the signed live policy, the generation authority, and a live acquire, kill and reconcile run as dh3-controller' }),
  'G-BYPASS-ACTIVATION': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'D3.9 owner ceremony',
    amended: 'D3.9 owner ceremony, only after F-1 is closed (doc 81 §4) and doc 81 §5 C-2 is met' }),
  'G-LEDGER-FRESHNESS-WITNESS': Object.freeze({ record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §6', field: 'owner_step',
    historical: 'a witness the controller cannot write (e.g. issuer-signed sequence checkpoints held outside the controller account, or a remote record)',
    amended: 'a witness the controller cannot write (e.g. issuer-signed sequence checkpoints held outside the controller account, or a remote record); F-1: the witness checkpoint is bound into the restore seal (doc 81 §4); doc 81 §5 C-2: transitionConfigured requires a signed policy before any live restore-seal continuation' }),
})
/** Doc 81 conditions no gate tracked before doc 84: gate -> the items its owner step names. Closing such a gate must dispose of every item in its closure (tests/d34-glue.test.mjs). */
export const TRACKED_CONDITIONS = Object.freeze({ 'G-ISSUER-KEYS': Object.freeze(['C-4']), 'G-ISSUER-ACCOUNTS': Object.freeze(['C-3']), 'G-RELEASER-CREDENTIAL': Object.freeze(['C-1']), 'G-RECOVERY-CREDENTIAL': Object.freeze(['C-1']),
  'G-BYPASS-ACTIVATION': Object.freeze(['F-1', 'C-2']), 'G-LEDGER-FRESHNESS-WITNESS': Object.freeze(['F-1', 'C-2']) })

/**
 * WORKER-GATE CLOSURE (doc 79): the owner-approved closed set of the worker-account stage-1 evidence (doc 78), in register order. Both gates were `open` (never `prepared`) before it.
 * The evidence was read at trusted main 79b14112 (dh3-cli pin e87d1767, re-pin PR #311, PT-0011); the run it binds goes STALE when the closure changes, which never reopens the gate.
 */
export const WORKER_CLOSURE_RECORD = 'docs/developer-harness-v3/79-worker-gates-closure-record.md'
export const WORKER_TRUSTED_MAIN = '79b141124998fa0c3754300a895586379ddfcc14'
export const WORKER_CLOSED = Object.freeze(['G-FULL-WORKER', 'G-EGRESS-FIREWALL'])
/** Gates the doc 78 stage-1 evidence does NOT close (doc 79 §5): they keep their historical status and entry. */
export const WORKER_NOT_CLOSED = Object.freeze({ 'G-WORKER-ACCOUNT': 'open', 'G-PROVIDER-AUTH': 'open', 'G-NEIGHBOR-TEST': 'open', 'G-ATTESTATION': 'prepared' })
export const WORKER_SECTIONS = Object.freeze({ 'G-EGRESS-FIREWALL': '§4.1', 'G-FULL-WORKER': '§4.2' })
export const WORKER_RESIDUALS = Object.freeze({ 'G-EGRESS-FIREWALL': Object.freeze(['FW-PROGRAM-SCOPE', 'FW-LAYER-UNISOLATED']), 'G-FULL-WORKER': Object.freeze(['G-NEIGHBOR-TEST', 'FULL-WORKER-HEADROOM']) })
const WORKER_RUN = Object.freeze(['1795a92fb91d92a14e55bfa5c300dfe14e94bfbebdc6ced96b9677679c301bdf', 'a1b3d44ee8a25760afe5e5cbc277fd517119963385b8a15727f4bed5c4463310', 'e87d1767aff8f7626e00d5b784a711ebba466d82', 'PR #311', 'PT-0011', 'scenarios 1-13 PASS', 'dh3-worker'])
export const WORKER_EVIDENCE_IDS = Object.freeze({
  'G-EGRESS-FIREWALL': Object.freeze(['DH3 QEMU loopback only', 'outbound, block', 'C:\\Users\\dh3-worker\\AppData\\Local\\PatelRep\\dh3\\runtime\\msys64\\ucrt64\\bin\\qemu-system-x86_64.exe', ...WORKER_RUN]),
  'G-FULL-WORKER': Object.freeze(['full-size admission', 'ram_mb 6144', '-m 6144M', ...WORKER_RUN]),
})

/**
 * BATCH A GATE CLOSURE (doc 80): the owner-approved closed set of the batch A implementation (PR #316) and one full verify-isolation run as dh3-worker with Docker Desktop running, in register order.
 * All three gates were `open` before it. The evidence was read at trusted main 16dd6c7d (dh3-cli pin 5beb7791, re-pin PR #317, PT-0013); the run goes STALE when the closure changes, which never reopens a gate.
 */
export const BATCH_A_CLOSURE_RECORD = 'docs/developer-harness-v3/80-batch-a-gates-closure-record.md'
export const BATCH_A_TRUSTED_MAIN = '16dd6c7dd55541042f7442fd1f5e3dc755db41f4'
export const BATCH_A_CLOSED = Object.freeze(['G-NEIGHBOR-TEST', 'G-D33-FOLLOWUPS', 'G-CLI-EFFORT'])
/** Gates the batch A evidence does NOT close (doc 80 §5): they keep their status. */
export const BATCH_A_NOT_CLOSED = Object.freeze({ 'G-WORKER-ACCOUNT': 'open', 'G-PROVIDER-AUTH': 'open', 'G-ATTESTATION': 'prepared', 'G-CRED-ISOLATION': 'open', 'G-OWNER-AUTH': 'open' })
export const BATCH_A_SECTIONS = Object.freeze({ 'G-D33-FOLLOWUPS': '§4.1', 'G-CLI-EFFORT': '§4.2', 'G-NEIGHBOR-TEST': '§4.3' })
export const BATCH_A_RESIDUALS = Object.freeze({
  'G-D33-FOLLOWUPS': Object.freeze(['R-QEMU-DLL-CLOSURE', 'R-QEMU-TOCTOU', 'R-QEMU-PIN-PROVENANCE', 'R-LOGIN-SCHEMELESS', 'R-LOGIN-CONSOLE-HOST', 'R-LOGIN-ORPHAN-SSH', 'R-LOGIN-REGEX-COST', 'R-LOGIN-FALSE-ABORT', 'R-LOGIN-JOIN-MODEL-ASSUMPTION', 'R-LOCK-MANUAL-RECOVERY', 'R-LOCK-PID-LIVENESS', 'R-LOCK-POINT-IN-TIME', 'R-PROXY-CLOSE-TRUNCATION']),
  'G-CLI-EFFORT': Object.freeze(['R-CLI-HELP-GUEST-REPORTED', 'R-CLI-EFFORT-RUNTIME-UNOBSERVED', 'R-CLI-PIN-CURRENCY', 'R-ACCEPT-LATEST-ORDER']),
  'G-NEIGHBOR-TEST': Object.freeze(['R-NEIGHBOR-WSL-UNDETECTED']),
})
/** The Claude version of the pinned guest binary the G-CLI-EFFORT evidence was captured on (a currency test compares it with infra/artifacts.json). */
export const BATCH_A_CLI_VERSION = '2.1.331'
const BATCH_A_RUN = Object.freeze(['7eaa7f1e3311f3c5e8d5a48a88b009be2d9b6c74cee44cbc08248c25cc573b09', 'b3353f9bebd30e8ed416419ae4c8b5dbc8fad88b113a49163f4f25c43d8dec38', '5beb779150825549851085ce89362ff0fbae2743', 'PR #317', 'PT-0013', 'scenarios 1-13 PASS', 'dh3-worker'])
export const BATCH_A_EVIDENCE_IDS = Object.freeze({
  'G-D33-FOLLOWUPS': Object.freeze(['PR #316', 'd0343ee35fc78d25c1207780acfc15fe12d893134347ddc36082cd1aaa605f9d', 'fcd97ab14862887d3a0718f8b8ef18f2c63107d7f1e290f5849356ede319b5b2', 'RUNTIME.QEMU_DIGEST', 'M377 and M378', 'PR #316', ...BATCH_A_RUN]),
  'G-CLI-EFFORT': Object.freeze(['identity.claude_cli', 'b296ad20ed563e8c57033bd8570724d63a508dd5a7c1de126e95edcbc73461f3', 'routes_supported true', `guest binary ${BATCH_A_CLI_VERSION}`, ...BATCH_A_RUN]),
  'G-NEIGHBOR-TEST': Object.freeze(['active_neighbors_exercised true', 'host_docker_desktop_running true', 'Docker Desktop running', ...BATCH_A_RUN]),
})

/**
 * OWNER RISK DECISIONS OF 2026-12-24 (doc 84): G-RESIDUALS closed from `open` by owner acceptance (accepted, not mitigated); G-PROVIDER-AUTH is NOT closed: it is `risk_accepted` with exactly this binding.
 */
export const RISK_RECORD = 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md'
export const RISK_TRUSTED_MAIN = '60f171232fcd45c92020c6cec6e9af997655409e'
export const RISK_CLOSED = Object.freeze(['G-RESIDUALS'])
export const RISK_ACCEPTED = Object.freeze({ 'G-PROVIDER-AUTH': Object.freeze({
  record: 'docs/developer-harness-v3/84-owner-risk-decisions-and-broker-approval-record.md §3', decided_on: '2026-12-24', decided_by: 'owner', provider_authorization: false,
      statement: 'The provider has not authorized this use. On 2026-12-24 the owner accepted the risk of proceeding on their own subscription. The acceptance covers one session at a time with the unmodified official program, and is reconsidered if the provider objects or restricts the account.',
      residuals_carried: Object.freeze(['V3-T18']) }) })

/**
 * NO-RELEASE COMPLETION GATE (doc 85): G-LIFECYCLE-P9 closed from `prepared` by owner decision. Its owner step has its historical words again (doc 63 §13 had amended them while it was unclosed).
 */
export const P9_CLOSURE_RECORD = 'docs/developer-harness-v3/85-pre-signing-batch-and-no-release-gate-closure-record.md'
export const P9_TRUSTED_MAIN = '0563319950c89ae4aba997e5907f26e4879f9ff3'
export const P9_CLOSED = Object.freeze(['G-LIFECYCLE-P9'])

/**
 * LOGIN AND EXTRA-USAGE GATE CLOSURE (doc 86): G-OWNER-AUTH and G-EXTRA-USAGE closed from `open` on the owner-run login, auth-check and probe of 2026-12-24 and 2026-12-25, read at trusted main 10138938
 * (dh3-cli pin 44ea4cc8, PR #346, PT-0024). Three result files were read from copies the owner made; the rest is owner-reported output (doc 86 §3). The runtime check of the 6 h fact is unchanged and independent of this register.
 */
export const LOGIN_CLOSURE_RECORD = 'docs/developer-harness-v3/86-update-a-and-login-gates-closure-record.md'
export const LOGIN_TRUSTED_MAIN = '10138938e208be17f2beac4a00f4aa127880d0f8'
export const LOGIN_CLOSED = Object.freeze(['G-OWNER-AUTH', 'G-EXTRA-USAGE'])
const LOGIN_RUN = Object.freeze(['owner decision in chat 2026-12-25', 'df9ff3bcff69129b57a4ce6cf72a6e20115ead6cbca2066645c449983dc1016f', 'dh3-worker', 'a12f60ec8b560cd8d5bf49b67850d00ee544013dda06a85fe6cc8e7ea97e7871', '44ea4cc83c0373b5f39a5d4786df78e5f957e790', 'PR #346', 'PT-0024'])

/**
 * CREDENTIAL ISOLATION GATE CLOSURE (doc 87): G-CRED-ISOLATION closed from `open` on the owner-run verify-isolation and verify-login-residue of 2026-12-26, read at trusted main 3d4a1429 (dh3-cli pin 169fd8ab, PR #348, PT-0025).
 * Its owner step has its historical words again (doc 86 §5.3 had amended them while it was unclosed).
 */
export const CRED_CLOSURE_RECORD = 'docs/developer-harness-v3/87-update-b-first-policy-and-credential-isolation-closure-record.md'
export const CRED_TRUSTED_MAIN = '3d4a14295c525f66363df727da69eedee53a9543'
export const CRED_CLOSED = Object.freeze(['G-CRED-ISOLATION'])

/** Every owner-approved closure set in landing order: its record, the trusted main its evidence was read at, the status its gates were closed FROM, the section each closure cites,
 *  the residuals each keeps OPEN and the live evidence identifiers each must name. */
export const CLOSURE_SETS = Object.freeze([
  Object.freeze({ name: 'D3.6 formal closure', record: D36_CLOSURE_RECORD, trusted_main: D36_TRUSTED_MAIN, closed: D36_CLOSED, from: 'prepared', sections: D36_SECTIONS, residuals: D36_RESIDUALS, evidence_ids: D36_EVIDENCE_IDS }),
  Object.freeze({ name: 'worker-gate closure', record: WORKER_CLOSURE_RECORD, trusted_main: WORKER_TRUSTED_MAIN, closed: WORKER_CLOSED, from: 'open', sections: WORKER_SECTIONS, residuals: WORKER_RESIDUALS, evidence_ids: WORKER_EVIDENCE_IDS }),
  Object.freeze({ name: 'batch A gate closure', record: BATCH_A_CLOSURE_RECORD, trusted_main: BATCH_A_TRUSTED_MAIN, closed: BATCH_A_CLOSED, from: 'open', sections: BATCH_A_SECTIONS, residuals: BATCH_A_RESIDUALS, evidence_ids: BATCH_A_EVIDENCE_IDS }),
  Object.freeze({ name: 'owner risk decisions of 2026-12-24', record: RISK_RECORD, trusted_main: RISK_TRUSTED_MAIN, closed: RISK_CLOSED, from: 'open', sections: Object.freeze({ 'G-RESIDUALS': '§4.1' }),
    residuals: Object.freeze({ 'G-RESIDUALS': Object.freeze(['V3-T16', 'R-GUEST-RELAYED-FACTS']) }), evidence_ids: Object.freeze({ 'G-RESIDUALS': Object.freeze(['owner decision in chat 2026-12-24', 'accepted, not mitigated', 'doc 81 §7 row 1']) }) }),
  Object.freeze({ name: 'no-release completion gate closure', record: P9_CLOSURE_RECORD, trusted_main: P9_TRUSTED_MAIN, closed: P9_CLOSED, from: 'prepared', sections: Object.freeze({ 'G-LIFECYCLE-P9': '§5.1' }),
    residuals: Object.freeze({ 'G-LIFECYCLE-P9': Object.freeze(['G-REMOTE-READER', 'P9-TRIGGER-ROW-ONLY']) }), evidence_ids: Object.freeze({ 'G-LIFECYCLE-P9': Object.freeze(['owner decision in chat 2026-12-24', 'PR #291', 'PT-0004', 'NO_RELEASE_REQUIRED', 'no_false_completion', '51657745197']) }) }),
  Object.freeze({ name: 'login and extra-usage gate closure', record: LOGIN_CLOSURE_RECORD, trusted_main: LOGIN_TRUSTED_MAIN, closed: LOGIN_CLOSED, from: 'open', sections: Object.freeze({ 'G-OWNER-AUTH': '§5.1', 'G-EXTRA-USAGE': '§5.2' }),
    residuals: Object.freeze({ 'G-OWNER-AUTH': Object.freeze(['G-CRED-ISOLATION', 'OWNER-LOGIN-EXPIRY', 'R-GUEST-RELAYED-FACTS', 'R-OWNER-REPORTED-OUTPUT']), 'G-EXTRA-USAGE': Object.freeze(['EXTRA-USAGE-FACT-6H', 'G-UNATTENDED-LONG-WAIT', 'R-GUEST-RELAYED-FACTS']) }),
    evidence_ids: Object.freeze({ 'G-OWNER-AUTH': Object.freeze(['dh3 login', 'dh3 auth-check', 'verified: true', 'claude_max_5x', '99c936273c85e4e322c68d99f80baeb3aada77cfbac5ace71328b4d929515785', 'aborted null', ...LOGIN_RUN]), 'G-EXTRA-USAGE': Object.freeze(['dh3 attest-extra-usage-off', 'dh3 probe-subscription', '2d64da00-8cc2-4d4b-915f-d5bc81e518a9', 'c7c116835ccca672e38b4f0726f9ae715a46be4454d18d096fa291a82000db88', 'enabled: false', 'expired after 6 h', 'AUTH.EXTRA_USAGE_UNVERIFIED', ...LOGIN_RUN]) }) }),
  Object.freeze({ name: 'credential isolation gate closure', record: CRED_CLOSURE_RECORD, trusted_main: CRED_TRUSTED_MAIN, closed: CRED_CLOSED, from: 'open', sections: Object.freeze({ 'G-CRED-ISOLATION': '§5.1' }),
    residuals: Object.freeze({ 'G-CRED-ISOLATION': Object.freeze(['R-GUEST-RELAYED-FACTS', 'RESIDUE-SCAN-SCOPE', 'RESIDUE-KEPT-VALUES', 'RESIDUE-RUN-CURRENCY']) }),
    evidence_ids: Object.freeze({ 'G-CRED-ISOLATION': Object.freeze(['owner decision in chat 2026-12-25', 'dh3 verify-isolation', 'scenarios 1-13 PASS', 'ab7fb433107c3d01441bef99d425fae7e99233f596de32d31280af1ade178bcd', 'dh3 verify-login-residue', '13 of 13 plants', 'the only credential the worker can read', 'ee448cb3e85d0be0705d0e3c1c18b42524c30ea189971d9e74ac7db493784a40', '8ac404540bbd18db69313e3705e2c6ebb424ffcfd27cb86f5705f28a87c795c1', '2a2ac33e89dd5adc0a3a06283cc0d7ff187a32939ee1b15e395b7fb7e80f93c8', '169fd8abc7c82fa71d42494e7ad526d2bb4dff53', 'dh3-worker', 'PR #348', 'PT-0025']) }) }),
])
/** Doc 94: the gates ADDED after the historical register, in register order. They never had another status than `open`. */
export const MILESTONE_ADDED = Object.freeze(['G-RESTORE-SEAL-BOUNDARY', 'G-OWNER-ACCEPTANCE-CHECKPOINT', 'G-RELEASE-RECOVERY-AUTHORITY', 'G-PRODUCTION-AUTHORIZATION-CHECKPOINT'])
/** The complete approved closed set, in register order. */
export const APPROVED_CLOSED = Object.freeze(HISTORICAL_REGISTER.rows.map((r) => r[0]).filter((id) => CLOSURE_SETS.some((s) => s.closed.includes(id))))
export const closureSetOf = (id) => CLOSURE_SETS.find((s) => s.closed.includes(id)) ?? null

export const closedIds = (gates) => gates.filter((g) => g.status === 'closed').map((g) => g.id)
export const historicalCounts = () => { const by = (s) => HISTORICAL_REGISTER.rows.filter((r) => r[1] === s).length; return { total: HISTORICAL_REGISTER.rows.length, open: by('open'), prepared: by('prepared'), closed: by('closed') } }
export const entryDigest = (g) => digestOf({ ...g })
export const entryDigestWithoutStatusAndClosure = (g) => { const { status, closure, ...rest } = g; if (Object.hasOwn(RISK_ACCEPTED, g.id)) delete rest.risk_acceptance; return digestOf(rest) } // only the risk-accepted gate may carry that field
