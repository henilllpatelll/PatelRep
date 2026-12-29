# 93. Corrections of the reader and of the evidence check before the second acceptance run

Status: code and tests on this branch; NOT installed, NOT pinned, V3 stays inactive. No gate is closed by this change. An independent review of it has NOT taken place yet.

## 1. The release of the web app is read from its page
The reader wanted a JSON document from the `web` address. The web app has none: it states its release in two meta tags of every page (`apps/web/app/layout.tsx`), and the release scripts read it there. So
`G-PRODUCTION-READER` could not close (`PRODUCTION.RUNTIME_IDENTITY_MALFORMED`). It failed closed.
- `webIdentityOf` (`transports/github/production-view.mjs`) takes exactly one tag per name, in exactly the form the app renders. None, two, another form or a longer name is no identity, and the production model is refused.
- The production model and `read_runtime` use the same function. A page may have 256 KB, a JSON identity still 16 KB. The live page had 14 KB on 2026-12-29 and was read correctly.
- The address of the API in the web app is not published in the page. The release reader's check for a drifted API address therefore has nothing to judge yet. It reads the tag `patelrep-api-url` when the web app carries one.

## 2. Runs in the reader's view
- A run counts as a run of a V3 candidate only when its branch `dh3/*` belongs to this repository. Runs of the Staging Candidate workflow all stay in the view, because they say whether the shared staging group is busy.
- A CI run on `main` whose jobs could not be read stays in the view with its incomplete listing. It still gives no CI Gate (doc 89 par. 3). New is that an older run of the same commit can no longer answer in its place. This replaces the
  sentence of doc 89 that such a run is left out. Mutation M1035 was changed in place for this reason: until this change it was "a CI run on main joins the view without a complete listing of its jobs"; results recorded before mean that one.

## 3. The evidence check names the account itself
`checkAcceptanceEvidence` compared the account in the receipts with the one the client measured and expected. It now also demands `serviceSid`, which the reviewer reads in the signed policy of the grant's revision. Without it, nothing is
consistent.

## 4. Left out on purpose
- **The limit of 2000 check runs** (doc 91): no change. The rule of a fresh head of `main` covers it, and GitHub's filter for the latest check runs does not make the list shorter (178 of 179 on 2026-12-29).
- **The bypass list of the ruleset** (`G-MERGE-STRATEGY-VERIFIED`): GitHub shows it only to an account that may change the ruleset, and the reader never gets that right. What the App's own token is shown has not been seen yet; the next
  acceptance run records it. The design of another proof starts from that answer.
- **The marks "not attested"** in the worker part of a policy: they stay until the two digests have a definition (gate `G-LIVE-ADAPTER`).
