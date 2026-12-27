# Developer Harness V3 — 89 GitHub as it really answers: the form of installation tokens and the reads of the reader

**Status.** Change record. It takes effect only when the reviewed implementation commit has landed on trusted `main` through the protected procedure (§6) and the owner has re-pinned the dh3 closure through a
protected-transition entry. It activates nothing and closes no gate: V2 and DH-01 remain authoritative, V3 remains **inactive**, and the register keeps the numbers of doc 87.

## 1. Why
**The token.** On 2026-12-26 the owner registered the read-only GitHub App of the reader (doc 87 §7, point 4) and ran one check of it from this host. GitHub accepted the key, the App and its installation had exactly
the five read permissions of `ROLE_TOKEN_PERMISSIONS.delivery_verifier`, and it reached this repository only. The installed code then refused the token with `TOKEN.RESPONSE_MALFORMED`. Every request of the first real
run would have failed in the same way.

GitHub finished the rollout of a new form of installation tokens on 2026-10-02: `ghs_<app id>_<JWT>`, about 520 characters, with a length that varies. It asks applications to treat a token as opaque. The code
accepted letters and digits only, and the GitHub doubles of the tests answered with the older form, so no test showed it.

**The reads.** On the same day the owner ran the reader's own operations against the real data of this repository, with GET requests only. Most of them worked. Two did not:
- `read_view` had not finished after 180 seconds and 280 requests; the reader refuses a view older than 60 seconds. The view read the jobs of each Staging Candidate run of seven days (128 runs) and every check of each of
  their commits, one after the other. On GitHub such a run carries the commit of `main` and no pull request (R-35, doc 40), so no rule can use them. The doubles gave these runs the candidate's commit.
- `read_commits` was refused by the path rule of the reader's own client, which allows no two dots in a row; the address of a commit range has three. Nothing called this operation yet and no test covered it.

Reading the code for the first point showed a third one: the checks of main's commit were bound before the jobs of main's CI run were known, so main's CI Gate would have counted for no run. All of these fail closed:
the reader would have refused, never answered wrongly.

## 2. Change: the token
- `transports/github/app-token.mjs` checks the prefix, the bearer-token alphabet and a generous bound. The checks of permissions, repository and expiry are unchanged.
- `orchestrator/live/custody.mjs`, `orchestrator/snapshot.mjs` and `orchestrator/delivery/diagnostics.mjs` recognise a credential by the same alphabet, so both forms are covered
  and nothing depends on the inner structure of a token.
- The GitHub doubles of the reader program and of the reader assembly answer with the new form. Other tests keep the older form, which stays accepted.

## 3. Change: the reads
- **Which runs are read further** (`transports/github/reader-handlers.mjs`). Jobs and checks are read for the runs at a V3 candidate's head: a `dh3/*` branch, a V3 pull request or a run on a `dh3/*` branch. Every Staging
  Candidate run stays in the view, because it shows whether the shared staging group is busy, but a run at another commit costs no further request.
- **Main's CI Gate.** For the newest 20 CI push runs on `main` the view reads the checks of the run's own check suite instead of every check of the commit. All jobs are known before the first check is bound. The
  rule itself is unchanged: a check counts only through a job of a complete listing of its own run attempt (R-38). As before, a CI run on `main` without a complete listing of its jobs is left out of the view, so its commit
  has no CI Gate there.
- **Side by side.** `mapBounded` in `transports/github/github-client.mjs` runs a group of independent reads at most six at once and keeps their order. The first failure refuses the whole group and no further item is started; a
  listing that is already being read may still ask for its next pages, which only reads. No view is returned after such a failure. The release tags of the production model (`production-view.mjs`) are read in the same way.
- **The path rule.** The client also accepts exactly `compare/<40 hex>...<40 hex>` below this repository. Every other path with two dots in a row stays refused before any request.

## 4. Verification
- Four new tests, one for the token form and three for the reads, and changes to existing ones. The new view test has the shape of the real data: 30 staging runs at main's commit, with and without a candidate that
  starts at the same commit.
- Fourteen permanent mutations, M1022 to M1035, were each detected.
- The results of the complete suite, of the review and of the owner's second check on real data are recorded in the pull request.

## 5. Limits
- The cause of the refused token is concluded from GitHub's announcement and from the code. The token itself was not looked at, because the check prints no token. The proof is the same check, run again on the installed new code.
- The check of the reads used the owner's login, not the App. What the App sees is proven only by the first real run. No `dh3/*` branch or pull request exists yet, so that part of a view has not been seen on real data.
- A view still costs one job listing for each run attempt at a candidate's head and one check listing for each such commit. Many candidates within the seven days make it slower
  again. The reader assembly has options for the window and for the greatest age of a view (`windowMs`, `maxViewAgeMs`), but the reader program (`transports/reader/reader-entry.mjs`) sets neither: another value is a
  reviewed code change.
- `read_commits` still has no caller. GitHub compares any two commits it knows, so a future caller must prove separately that a commit belongs to `main`.
- R-35 stays open: this change makes the runs it describes cheap, it does not bind them to a candidate.

## 6. Publication procedure
Implementation PR (draft) → independent review → the owner re-pins from the reviewed commit inside that PR → the complete V3 suite → a register-only PR with the protected-transition entry → the owner merges that
entry → an ordinary merge of `origin/main` into the implementation PR → fresh CI Gate and Staging Gate on its exact head → the owner merges it → one installation and the host runs on the new pin.
