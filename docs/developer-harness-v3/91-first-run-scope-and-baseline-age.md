# Developer Harness V3 — 91 The first real run: which gates it can close, and how old its baseline may be

**Status.** Record of findings made while the first real run was prepared (2026-12-27 and 2026-12-28). It changes no code, activates nothing, closes no gate and authorizes no run. V2 and DH-01 remain authoritative and V3 remains
**inactive**. The run itself has not happened: every result of it is UNOBSERVED.

It corrects two points of doc 87 §7. The order of the steps there stays as it is.

## 1. The first run can close two gates, not four
Doc 87 §7 speaks of "the four gates that this run can close". Two of them cannot be met with the installed code:

| Gate | First run | Reason |
|---|---|---|
| `G-REMOTE-READER` | can be met | |
| `G-INTENT-EVALUATOR` | can be met | |
| `G-MERGE-STRATEGY-VERIFIED` | cannot be met | The judgment needs the bypass list of the ruleset. GitHub shows `bypass_actors` only to a caller with write access to the ruleset (REST documentation, "Get a repository ruleset"). The reader is read-only. |
| `G-PRODUCTION-READER` | cannot be met | The reader expects the release of the web app as JSON. The web app publishes it only as meta tags in its HTML, where the release scripts read it. |

- Both refusals are right. A list that GitHub does not show is never taken as an empty list, and a release that cannot be read is never guessed.
- The reader does not get write rights to change this. The bypass list needs another proof, and that is a design decision of a later update.
- The request for `G-MERGE-STRATEGY-VERIFIED` stays in the run: its answer records exactly what the App is shown. The request for `G-PRODUCTION-READER` is left out of the signing trip.
- So the expected result is: all evidence genuine, two gates met, one gate not met. That is not a failed run.
- Closing a gate still needs its own record and an owner decision.

## 2. The baseline must be a fresh commit of `main`
`read_checks` lists every check run of the baseline commit, and the client refuses a listing of more than 20 pages of 100. It never shortens one.

The scheduled health check (`deploy-check.yml`) adds its check runs to the head of `main`, day and night. Observed on `f124036d`, merged 2026-12-27 19:54Z:

| Time (UTC) | Check runs |
|---|---|
| 2026-12-28 10:33 | 573 |
| 2026-12-28 11:04 | 592 |

That is 37 to 39 in an hour, so a head of `main` passes 2000 about two days after its merge. After that `G-REMOTE-READER` cannot be met on it.

Rule for the first run:
1. The baseline is a commit that was merged at most 36 hours before the last step of the run.
2. Nothing else is merged between the first owner step with that baseline and the end of the run.
3. The number of check runs is looked at before the configuration is installed and again before the grants are signed. Above 1500, a new head of `main` is taken first.

The health check stays on. Reading only the newest run of each name, or a higher limit, is a choice for a later update.
