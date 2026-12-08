# Developer Harness V3 — 44 D3.7 release planning, trusted release controller, production verification

## 1. Release decision and planning (D3.7-C) — `release/release-planner.mjs`
* For every merged change the reader signs a `release_decision` from the trusted change set of the VERIFIED merge: `release_required` (API, web, migrations, root build files, or anything unknown — fail safe), `no_release_required` (docs, harness code, tests), `mobile_distribution_required` (EAS: V3 has no distribution authority → owner decision).
* `planRelease` (pure): waits while a release/recovery is active, a decision is pending, one of OUR merges is unresolved (a newer coherent candidate is about to exist), production state is unknown, production is busy (ours or anyone's) or the runtime is inconsistent. Target = the NEWEST verified V3 merge commit whose task still needs a release — never an arbitrary newer main commit; every earlier pending task is included (one coherent release). A release identity (target sha) is used once (DB-unique); after a failed release only a NEWER merge (the forward fix) can carry the changes (`AWAITING_NEWER_TARGET`).

## 2. Release controller (D3.7-D) — `release/release-controller.mjs`
`planned → requested → released → stabilizing → verified_healthy` (release row), tasks `merged → production_release → production_verification → completed`.
1. Plan + production ownership in one transaction (`release_reservations`, one owner, DB-unique).
2. Reader `release_admission` (signed document): target is a verified V3 merge on main with CI Gate green; production not busy; runtime consistent and equal to the newest managed Release (or, with an open quarantined incident, a forward fix descending from the failed sha → `reentry_source_run_id`); the release RANGE (first-parent, production → target) contains only V3 receipts or verified external PR merges (CI Gate + Staging Gate on the head, tree equality) — anything else (e.g. a direct push) → `UNVERIFIED_INCLUDED_CHANGE` → owner; every V3 change needing a release is listed.
3. Effect `production_release` (identity `production_releaser`, credential `production_release`): `production-release.yml` with exactly `{release_sha, version_bump: patch, automation_source_run_id: <request id>[, reentry_source_run_id]}`; validator re-checks admission, ownership, idle production and that production has not changed since the admission. A workflow_dispatch has no body: never confirmed by the response; reconciled when the reader finds THE run of our request id. **Never concluded absent by time** (`NO_TIME_ABSENCE_ACTIONS`): an unresolvable dispatch is retained and production stays owned (`unresolved`).
4. Reader `release_receipt`: our run completed, evidence `disposition: released`, `production_verified`, API + web `deployed_and_verified`, Release record created, runtime (API and web) = target sha + version.

Under the CURRENT workflows a V3 request is refused before eligibility (`PROVENANCE_REFUSED`) → terminal suspension; production untouched (test d37-release). Under the authoritative policy every release effect is refused (`ACTIVATION.NOT_ACTIVE`, or no admission type).

## 3. Production verification and completion rules (D3.7-E)
`production_verification` evidence is issued only when ALL hold: stabilization artifact `stabilize_released` with outcome `stable` (or `transient_unconfirmed` + one extra clean read); at least 2 Deploy Health reads after the release, all OK and on the target sha, spread ≥ 5 min; ≥ 15 min since the release completed; runtime API/web sha + version = the release, `/health` ok, `/ready` ready + `database: compatible`; web API URL = the live API (`EXPECTED_API_URL`); no open incident. Never from one HTTP request.

| Milestone / state | Evidence required |
|---|---|
| `merged` | reader `merge_receipt` (doc 43) |
| release `released` (tasks `production_verification`) | reader `release_receipt` |
| `stabilizing` | waiting for the stabilization verdict / health window (bounded by `releaseRunMaxMs`) |
| `verified_healthy` → tasks `completed` | reader `production_verification`; DB trigger `no_false_completion` |
| `unhealthy` / `recovery_required` (tasks `production_incident`) | any verification refusal or failed release evidence |
| technical suspension / genuine owner blocker | doc 45 |
| `completed` without release | reader `release_decision = no_release_required` + lifecycle P9 edge (authoritative lifecycle: fails closed) |
