# 93. Corrections before the second acceptance run: reader, evidence check, scheduled task, accounts

Status: code and tests on this branch; NOT installed, NOT pinned, V3 stays inactive. No gate is closed by this change. One independent read-only AI review (2026-12-29) ended with GO WITH CONDITIONS, nothing critical or high. Its corrections are built (sections 1, 4, 5, 6); a second look at them found that a missing API address hid an open incident; that is corrected too (section 1).

## 1. The release of the web app is read from its page
The reader wanted a JSON document from the `web` address. The web app has none: it states its release in two meta tags of every page (`apps/web/app/layout.tsx`), and the release scripts read it there. So
`G-PRODUCTION-READER` could not close (`PRODUCTION.RUNTIME_IDENTITY_MALFORMED`). It failed closed.
- `webIdentityOf` (`transports/github/production-view.mjs`) takes exactly one tag per name, in exactly the form the app renders. None, two, another form or a longer name is no identity, and the production model is refused.
- The production model and `read_runtime` use the same function. A page may have 256 KB, a JSON identity still 16 KB. The live page had 14 KB on 2026-12-29 and was read correctly.
- The address of the API in the web app is not published in the page. Until now a page without the tag `patelrep-api-url` counted as "address right", so the check for a drifted address could never fire. Now a missing tag is
  `ISSUER.API_URL_UNVERIFIED`: V3 cannot confirm a production release until the web app publishes the tag. That is a change of the product with its own PR, and it is needed only before V3 releases by itself. A missing tag is no
  reason for a rollback, a wrong address is one (`recovery-policy.mjs` is unchanged). An open incident is judged before the address, so a missing tag cannot hide it.

## 2. Runs in the reader's view
- A run counts as a run of a V3 candidate only when its branch `dh3/*` belongs to this repository. Runs of the Staging Candidate workflow all stay in the view, because they say whether the shared staging group is busy.
- A CI run on `main` whose jobs could not be read stays in the view with its incomplete listing. It still gives no CI Gate (doc 89 par. 3). New is that an older run of the same commit can no longer answer in its place. This replaces the
  sentence of doc 89 that such a run is left out. Mutation M1035 was changed in place for this reason: until this change it was "a CI run on main joins the view without a complete listing of its jobs"; results recorded before mean that one.

## 3. The evidence check names the account itself
`checkAcceptanceEvidence` compared the account in the receipts with the one the client measured and expected. It now also demands `serviceSid`, which the reviewer reads in the signed policy of the grant's revision. Without it, nothing is
consistent.

## 4. The scheduled task (corrects doc 88 §2 and §6)
Measured with the tasks of `dh3-reader` on 2026-12-27 and 2026-12-28:
- **The check refused the right task.** Windows leaves the run level and `Enabled` out of an export when they have their default. Only these two may be absent now; written out they must be exact. Every other required
  setting must be written out, because the default of most of them is another value. The export of the real task is a test now.
- **The printed plan could not register the task.** Windows registers an S4U task of another account only with the password of that account. The plan now gives the account a random password, registers, and replaces it by
  a second random one in every case. Nobody sees either. So the owner's own password for the account of the plan (`dh3-worker`, `dh3-reader`) is void afterwards and must be set again. The plan uses the calls that registered the real tasks, never replaces an
  existing task, and makes a missing task folder with rights for SYSTEM and Administrators only. It reads the owner and the rights of the folder back, also of an existing one, and stops before it touches a password when the
  owner is not Administrators or anybody else has rights. The owner counts because every signed-in user may make a folder at the top of the task library (read on this host on 2026-12-29), and an owner may change the rights later. It says "the task is registered" directly after the registration, so the owner knows it even when the last change of the password fails. The plan as printed now has been parsed by Windows PowerShell, not run.
- The account needs the right "Log on as a batch job". The plan says so; it does not give or check it.

## 5. Refused environment names
A name of the .NET runtime (`COR_*`, `CORECLR_*`, `DOTNET_*`, `COMPLUS_*`, `APPDOMAIN_MANAGER_*`) is refused even when a pin allows it. `CURL_CA_BUNDLE` is not on the list on purpose: no program of V3 runs curl or reads it, and an installed
database sets it for the whole machine, so refusing it would stop every service here and protect nothing.

## 6. The accounts themselves
`infra/accounts.mjs check-roles` (read only, needs an elevated window) checks the preconditions of doc 92 §3 for all 17 accounts of the custody map: each exists, is an account of its own, is in `Users` only, holds none of the
refused user rights directly, through a group every sign-in has, through the group of NTLM sign-ins or the machine's group `None`, and no Windows service runs as one of them. A per-user service runs as whoever is signed in, so
the owner of its process counts. Without a readable process it is judged by another per-user service of the same sign-in (the same end of the name, such as `_16d012`); when none of them names an account, that is a refusal.
The first version excused every such service without a process, although its user could be a role. Something that could not be read is a refusal, and so is a reading without the group Administrators.
Limits: an administrator can hide a service from this reading. Run it while no window of a service account is open: an account that is signed in is reported, or cannot be judged.
Mutation M1059 was changed in place for this reason: until this change it was "a running per-user service of an unknown account is excused"; results recorded before mean that one. On 2026-12-29 a run without elevation, with the code before these corrections, read 17 accounts and 305 services and named one problem, the missing elevation. The elevated run has NOT taken place yet.

## 7. Left out on purpose
- **The limit of 2000 check runs** (doc 91): no change. The rule of a fresh head of `main` covers it, and GitHub's filter for the latest check runs does not make the list shorter (178 of 179 on 2026-12-29).
- **The bypass list of the ruleset** (`G-MERGE-STRATEGY-VERIFIED`): GitHub shows it only to an account that may change the ruleset, and the reader never gets that right. What the App's own token is shown has not been seen yet; the next
  acceptance run records it. The design of another proof starts from that answer.
- **The marks "not attested"** in the worker part of a policy: they stay until the two digests have a definition (gate `G-LIVE-ADAPTER`).
