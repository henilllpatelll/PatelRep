# Developer Harness V3 — 81 Track 1 review record: P12r2c1, P12r3, R57T2, F-1 status, protected proposal P15 and owner decisions

**Status.** Review record and decision record (2026-12-21). It changes no gate status. P15 takes effect only when the owner has applied the reviewed patch byte for byte,
the change has landed on trusted `main` through the protected procedure and the owner has re-pinned the dh3 closure through a protected-transition entry (PT-0017).
V2 and DH-01 remain authoritative, V3 remains **inactive** (`activation.active_actions` stays `[]`); the register keeps **43 gates: 27 open, 6 prepared, 10 closed**.
Historical documents are not rewritten; where this record states a newer status (§4) the older statement is history, not current.

## 1. Scope and method
Three protected proposals were integrated in the D3.9 chain without an independent review (manifest: "NOT independently reviewed"): **P12r2c1** (key separation by
parsed key identity), **P12r3** (signed live authority, authenticated policy loading) and **R57T2** (no security-review waiver in the lifecycle). Two independent,
read-only reviewers examined them on trusted `main` `b35975db` (2026-12-21); one of them also assessed the current status of the D3.8 residual **F-1** (restore seal
trust boundary). The lead verified the Medium findings by reading the cited code and ran the five reviewed suites on `b35975db` (55/55 pass, including the F-1
known-residual test). P14's parts of `authority/contract.mjs` had their own review (manifest P14 entry) and were out of scope except where they interact.

## 2. Verdicts
| Proposal | Verdict | Conditions |
|---|---|---|
| P12r2c1 | **GO** | test gaps only |
| P12r3 | **GO WITH CONDITIONS** | M-1 fixed (P15); L-1, L-3, L-5 fixed (P15); L-2, L-4 dispositioned (§3) |
| R57T2 | **GO WITH CONDITIONS** | no path to publishing, merge or release skips a security review; REL-1 needs an owner decision before production actions are activated (§5); the resume Low fixed (P15) |

## 3. Findings and disposition
| Id | Severity | Class of finding | Disposition |
|---|---|---|---|
| M-1 | Medium | authority-key separation did not compare two revocation entries of the same role, so one key could be listed under two key ids (revocation is by key id) | **P15** (`contract.mjs`): one key under two revocation ids is `AUTHORITY.ROLE_OVERLAP` |
| L-1 | Low | the native-helper "distinct paths" rule compared spellings | **P15**: the three helpers must pin three different programs (distinct sha256) |
| L-2 | Low | the accounts record does not bind role names to a fixed set in the loader | consumers check every role they need (`provisioningProblems`, live assembly); revisit with the live assembly (pre-live condition C-3, §5) |
| L-3 | Low | the evidence clock skew had no upper bound and also bounds how far ahead a signed policy may be issued | **P15**: `limits.evidence_clock_skew_seconds` <= 300 (`MAX_EVIDENCE_CLOCK_SKEW_SECONDS`) |
| L-4 | Low | manifest text of P12r2c1 / P12r3 reads "proposed" and predates P14 | `status: "proposed"` is the manifest's convention for every D3.9 chain entry; the integration state is `orchestrator/sim/authority-state.mjs` `D39_CHAIN`. Historical entries stay byte-for-byte; this record and the P15 entry carry the review |
| L-5 | Low | a different revision signed at the accepted sequence was reported as an ordinary rollback | **P15**: `POLICY.SIGNED_EQUIVOCATION` (only after the signature and the root pin verified). It means a second, validly signed policy at the accepted sequence: an equivocating root, or a stale / rotated-out root that is still installed; `SIGNED_EXPIRED` and `SIGNED_FROM_FUTURE` are reported first when they apply. Diagnostic: no code branches on it |
| R-L1 | Low | resuming into `security_review` did not set `security_review_required` (fails safe) | **P15** (`lifecycle.mjs`): every entry into `security_review`, a resume included, sets it |
| R-L2 | Low | `task-lifecycle.json` lists `independent_review -> publishing` although R57T2 always refuses it | **kept**: the reducer reads `forward` (`lifecycle.mjs`), and R57T2 refuses this edge explicitly with `TRANSITION.SECURITY_REVIEW_REQUIRED`, which is more specific than `TRANSITION.ILLEGAL`. (The reviewer's premise that no code reads `forward` was checked and is incorrect.) |
| R-L3 | Low | a forward-fix task copied the original's flag | class A: `release-recovery.mjs` creates derived tasks with `security_review_required: true` |
| REL-1 | Medium (fails closed) | production release and recovery require a still-valid candidate security review; nothing renews it after merge | **open, owner decision** (§5 C-1) |
| U-1 | unverified | the restore-seal transition path accepts a loaded policy, not necessarily a signed one | not reachable today: no live code constructs the restore seal gate and its continuation input is disabled by default; pre-live condition C-2 (§5) |
| — | test gaps | listed refusal paths without a test | class A tests and mutations in the same change (M582+) |

The policy store's second-line commit check still reports a same-sequence fork as `POLICY.SIGNED_ROLLBACK`; verification runs first and reports
`POLICY.SIGNED_EQUIVOCATION`, so the second line is not reached for that case.

## 4. F-1 (restore seal trust boundary): current status
F-1 stays **open and activation-blocking**. It does **not** block the key ceremony; the ceremony is a prerequisite for closing it.
- **Implemented on `main`:** a reader-signed seal per restore epoch, committed to the admission, the pre-seal evidence set, the authority sequence and a
  canonical full authority-state inventory digest (the former item A4 is implemented); an authenticated restore admission with its own sequence and monotone epoch
  memory; the seal gate at every effect, at startup and on owner decisions; the live reader takes its restore and revocation authorities from the signed policy.
- **Residual:** state written between the post-restore release and the reader's first read is sealed in as the baseline; the reader shares the controller's account
  until the issuer accounts exist; no freshness witness is bound into the seal yet; writers with administrative or store access; edits after the seal are detected at
  the next verification, not at once.
- **Closing it:** engineering (seal inside the exclusive restore window; the reader recomputes the expected state from the admitted backup and refuses to seal on
  any difference; bind the witness checkpoint into the seal), which is meaningful only once the ceremony has created the reader and authority accounts and keys;
  then an explicit owner acceptance of the residual that remains (administrative writers, a hostile controller after the seal).
- **Superseded statements:** doc 55 (F-1 row, "remediation: none"), doc 52 (mechanism description), docs 62/63 ("not implemented"), doc 69 (A4 "open") and doc 70
  (owner-path seal "open") describe earlier states.

## 5. Conditions before live use (recorded, not closed here)
- **C-1 (REL-1, owner decision before activating `production_release` / `production_recovery`).** Choose one: a post-merge re-attestation of the security review
  bound to the exact merged commit; or recovery (rollback) not requiring a fresh candidate review because it returns to a previously released state; or V3 release
  and rollback stay manual. Until decided these actions stay inactive (they already require activation).
- **C-2.** Before any live wiring of the restore-seal continuation, `transitionConfigured` requires a SIGNED policy.
- **C-3.** With the live assembly, the accounts record binds each role to its account class in the loader or the assembly refuses unknown roles.
- **C-4 (ceremony).** The first signed policy names `restore_admission_authority` and `revocation_authority` (the live reader refuses to start without them); every
  revocation key is a different key; `limits.evidence_clock_skew_seconds` <= 300.

## 6. Independent review of the frozen P15
A separate read-only reviewer examined the frozen patch (`proposals/P15-d39-review-remediation-p12r3-r57t2.patch`, sha256 `96ecf34a…`) and the ordinary changes:
**GO WITH CONDITIONS, no re-cut.** The protected bytes are correct and complete for the five findings; existing mutation anchors are untouched. Conditions C1 / C2
are evidence a read-only reviewer cannot produce (digest, exact reproduction, green suites, mutations detected) and are supplied with the change. Low findings:
the order of the equivocation check (reported only after the signature, signer and root checks) was not pinned by a test (closed: ordinary test and mutation M590);
the meaning of `POLICY.SIGNED_EQUIVOCATION` (§3 L-5). Informational: the skew is read before validation, but no policy is accepted without the cap; a future
back-edge into `security_review` would not set the flag but still fails safe.

## 7. Owner decisions recorded here
Made in chat on 2026-12-20 and 2026-12-21; recorded for provenance. Register statuses are unchanged.
| Date | Decision |
|---|---|
| 2026-12-20 | `G-RESIDUALS`: decide and close after the provider's reply (the credential type changes the same-destination exfiltration risk); close in the same re-pin cycle as the next gate closure |
| 2026-12-20 | `G-DERIVED-TASK-AUTHORITY`: off for first activation (`derived_tasks.enabled = false` in the first signed live policy); revisit after real releases |
| 2026-12-20 | Credential gates (publisher, merger, releaser, recovery): one GitHub App per role, its private key only in that role's own broker OS account, permissions = `transports/github/app-token.mjs` `ROLE_TOKEN_PERMISSIONS`; not per-action tokens (this supersedes the "per-action" wording of the `G-PUBLISHER-CREDENTIAL` title, which is unchanged here) |
| 2026-12-20 | Production approval: the owner is a required reviewer on the production environment for V3 releases and rollbacks at first activation, not before (changing it now would also affect the existing Release Engineer path) |
| 2026-12-20 | `MAX_POLICY_TTL` = 30 days (P14); `task_ingress` and `trusted_publisher` get two dedicated issuer accounts (Track 1 PR-1) |
| 2026-12-21 | Signing device for the root-of-trust ceremony: a separate offline computer (not a hardware key); it must run the pinned Node 24.24.0 |
