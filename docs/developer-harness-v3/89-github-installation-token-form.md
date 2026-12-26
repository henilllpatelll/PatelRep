# Developer Harness V3 — 89 The form of GitHub installation tokens

**Status.** Change record. It takes effect only when the reviewed implementation commit has landed on trusted `main` through the protected procedure (§5) and the owner has re-pinned the dh3 closure through a
protected-transition entry. It activates nothing and closes no gate: V2 and DH-01 remain authoritative, V3 remains **inactive**, and the register keeps the numbers of doc 87.

## 1. Why
On 2026-12-26 the owner registered the read-only GitHub App of the reader (doc 87 §7, point 4) and ran one check of it from this host. GitHub accepted the key, the App and its installation had exactly the five read
permissions of `ROLE_TOKEN_PERMISSIONS.delivery_verifier`, and it reached this repository only. The installed code then refused the token with `TOKEN.RESPONSE_MALFORMED`. Every request of the first real run would have
failed in the same way.

GitHub finished the rollout of a new form of installation tokens on 2026-10-02: `ghs_<app id>_<JWT>`, about 520 characters, with a length that varies. It asks applications to treat a token as opaque. The code
accepted letters and digits only, and the GitHub doubles of the tests answered with the older form, so no test showed it.

## 2. Change
- `transports/github/app-token.mjs` checks the prefix, the bearer-token alphabet and a generous bound. The checks of permissions, repository and expiry are unchanged.
- `orchestrator/live/custody.mjs`, `orchestrator/snapshot.mjs` and `orchestrator/delivery/diagnostics.mjs` name both forms as a credential.
- The GitHub doubles of the reader tests answer with the new form.

## 3. Verification
- One new test for the token form and additions to two existing ones. Six permanent mutations, M1022 to M1027, were each detected.
- The result of the complete suite and of the review is recorded in the pull request.

## 4. Limits
- The cause is concluded from GitHub's announcement and from the code. The refused token itself was not looked at, because the check prints no token. The proof is the same check, run again on the installed new code.
- No reader operation has run against GitHub yet. Another difference between the doubles and GitHub can still show up in the first real run.

## 5. Publication procedure
Implementation PR (draft) → independent review → the owner re-pins from the reviewed commit inside that PR → the complete V3 suite → a register-only PR with the protected-transition entry → the owner merges that
entry → an ordinary merge of `origin/main` into the implementation PR → fresh CI Gate and Staging Gate on its exact head → the owner merges it → one installation and the host runs on the new pin.
