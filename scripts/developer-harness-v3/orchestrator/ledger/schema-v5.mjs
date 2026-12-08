// Developer Harness V3 (D3.7) — ledger schema V5 (merge receipts, releases, release ownership, release decisions, production recoveries). ADDITIVE: V1-V4 are byte-for-byte unchanged
// (their digests are pinned by tests). The only object V5 removes is the D3.6 placeholder trigger that refused EVERY `merged` milestone; it is replaced by a trigger that admits a
// `merged` milestone only together with a recorded, verified merge receipt. Nothing here performs or authorizes an effect; every merge/release/recovery action stays inactive.
export const V5 = `
-- one row per VERIFIED merge (the reader's signed merge_receipt, never a controller fact). A merge commit is merged once; a task candidate is merged once.
CREATE TABLE merge_receipts (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  pr_number INTEGER NOT NULL,
  candidate_sha TEXT NOT NULL,
  candidate_tree TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  merge_commit_sha TEXT NOT NULL UNIQUE,
  method TEXT NOT NULL CHECK (method IN ('merge','squash')),
  parents_json TEXT NOT NULL,
  merged_by TEXT NOT NULL,
  independent_actor INTEGER NOT NULL CHECK (independent_actor IN (0,1)),
  evidence_id TEXT NOT NULL UNIQUE,
  receipt_digest TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, candidate_sha)
) STRICT;
CREATE TRIGGER merge_receipts_append_only_u BEFORE UPDATE ON merge_receipts BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;
CREATE TRIGGER merge_receipts_append_only_d BEFORE DELETE ON merge_receipts BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;
DROP TRIGGER delivery_milestones_no_merged;
CREATE TRIGGER delivery_milestones_merged_requires_receipt BEFORE INSERT ON delivery_milestones WHEN NEW.milestone = 'merged' AND NOT EXISTS (
  SELECT 1 FROM merge_receipts r WHERE r.task_id = NEW.task_id AND r.candidate_sha = NEW.candidate_sha AND r.evidence_id = NEW.evidence_ref) BEGIN SELECT RAISE(ABORT, 'LEDGER.MERGED_REQUIRES_VERIFIED_MERGE_RECEIPT'); END;
-- a merge cannot be un-merged: its milestone is never invalidated (a merged change is reverted by a NEW task, task-lifecycle.json cancellation rule)
CREATE TRIGGER delivery_milestones_merged_final BEFORE UPDATE OF invalidated_at ON delivery_milestones WHEN OLD.milestone = 'merged' AND NEW.invalidated_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'LEDGER.MERGED_IS_FINAL'); END;
-- one row per production release identity (= the exact target sha); a recovery is its own row. state is the RELEASE's state, the tasks keep their own lifecycle.
CREATE TABLE releases (
  release_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('release','recovery')),
  target_sha TEXT NOT NULL,
  anchor_task_id TEXT NOT NULL REFERENCES tasks(task_id),
  previous_sha TEXT,
  previous_version TEXT,
  version TEXT,
  request_id TEXT NOT NULL UNIQUE,
  plan_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('planned','requested','released','stabilizing','verified_healthy','unhealthy','recovery_required','recovering','recovered','refused','failed','suspended')),
  run_id INTEGER,
  outcome_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
-- never two release identities for the same target, never two recoveries of the same failed release
CREATE UNIQUE INDEX one_release_per_target ON releases(target_sha) WHERE kind = 'release';
CREATE TRIGGER releases_no_delete BEFORE DELETE ON releases BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;
CREATE TRIGGER releases_identity BEFORE UPDATE OF release_id, kind, target_sha, anchor_task_id, request_id, plan_digest ON releases BEGIN SELECT RAISE(ABORT, 'LEDGER.RELEASE_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER releases_final BEFORE UPDATE OF state ON releases WHEN OLD.state IN ('verified_healthy','recovered','refused') AND NEW.state <> OLD.state BEGIN SELECT RAISE(ABORT, 'LEDGER.RELEASE_FINAL'); END;
-- which merged task changes a release contains (every one with a verified merge receipt whose commit is in the release range)
CREATE TABLE release_tasks (
  release_id TEXT NOT NULL REFERENCES releases(release_id),
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  merge_commit_sha TEXT NOT NULL REFERENCES merge_receipts(merge_commit_sha),
  PRIMARY KEY (release_id, task_id)
) STRICT;
CREATE TRIGGER release_tasks_append_only_u BEFORE UPDATE ON release_tasks BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;
CREATE TRIGGER release_tasks_append_only_d BEFORE DELETE ON release_tasks BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;
-- the ONE production: at most one V3 release or recovery effect owns it at a time; an unresolved owner keeps it (never released by a timeout or a heartbeat)
CREATE TABLE release_reservations (
  reservation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind = 'production'),
  release_id TEXT NOT NULL REFERENCES releases(release_id),
  state TEXT NOT NULL CHECK (state IN ('held','unresolved','released')),
  acquired_at INTEGER NOT NULL,
  released_at INTEGER,
  release_basis TEXT
) STRICT;
CREATE UNIQUE INDEX one_production_owner ON release_reservations(kind) WHERE state IN ('held','unresolved');
CREATE TRIGGER release_reservations_final BEFORE UPDATE OF state ON release_reservations WHEN OLD.state = 'released' BEGIN SELECT RAISE(ABORT, 'LEDGER.RESERVATION_RELEASED'); END;
CREATE TRIGGER release_reservations_no_delete BEFORE DELETE ON release_reservations BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;
-- the deterministic release decision for each merged change (from trusted facts of the merge commit), signed by the reader as release_decision evidence
CREATE TABLE release_decisions (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  merge_commit_sha TEXT NOT NULL REFERENCES merge_receipts(merge_commit_sha),
  decision TEXT NOT NULL CHECK (decision IN ('release_required','no_release_required','mobile_distribution_required')),
  classification_json TEXT NOT NULL,
  evidence_id TEXT NOT NULL UNIQUE,
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, merge_commit_sha)
) STRICT;
CREATE TRIGGER release_decisions_append_only_u BEFORE UPDATE ON release_decisions BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;
CREATE TRIGGER release_decisions_append_only_d BEFORE DELETE ON release_decisions BEGIN SELECT RAISE(ABORT, 'LEDGER.APPEND_ONLY'); END;
-- bounded, durable recovery attempts per failed release (the circuit breaker and the budgets read these, never memory)
CREATE TABLE production_recoveries (
  recovery_id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES releases(release_id),
  failure_class TEXT NOT NULL,
  strategy TEXT NOT NULL CHECK (strategy IN ('reobserve','wait_provider','retry_release','observe_existing_rollback','dispatch_rollback','forward_fix','suspend','owner_blocker')),
  attempt INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('started','succeeded','failed','refused','unresolved')),
  target_sha TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (release_id, strategy, attempt)
) STRICT;
CREATE TRIGGER production_recoveries_no_delete BEFORE DELETE ON production_recoveries BEGIN SELECT RAISE(ABORT, 'LEDGER.NO_DELETE'); END;
-- NO FALSE COMPLETION (defence in depth below the controller): a merged task completes without a release ONLY with a recorded no-release decision; a released task completes ONLY when a
-- release containing its merge commit is verified healthy. Enforced on the lifecycle event row itself.
CREATE TRIGGER no_false_completion BEFORE INSERT ON task_events WHEN NEW.to_state = 'completed' AND NEW.from_state IN ('merged','production_verification') AND (
  (NEW.from_state = 'merged' AND NOT EXISTS (SELECT 1 FROM release_decisions d WHERE d.task_id = NEW.task_id AND d.decision = 'no_release_required')
     AND (SELECT json_extract(lifecycle_json, '$.production_required') FROM tasks WHERE task_id = NEW.task_id) = 1) OR
  (NEW.from_state = 'production_verification' AND NOT EXISTS (SELECT 1 FROM release_tasks rt JOIN releases r ON r.release_id = rt.release_id WHERE rt.task_id = NEW.task_id AND r.state = 'verified_healthy')))
  BEGIN SELECT RAISE(ABORT, 'LEDGER.COMPLETION_WITHOUT_VERIFIED_OUTCOME'); END;
CREATE TRIGGER al_merge_receipt AFTER INSERT ON merge_receipts BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('merge_receipt', NEW.task_id || ':' || NEW.merge_commit_sha, NEW.recorded_at); END;
CREATE TRIGGER al_release AFTER INSERT ON releases BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('release_' || NEW.kind, NEW.release_id, NEW.created_at); END;
CREATE TRIGGER al_release_state AFTER UPDATE OF state ON releases WHEN NEW.state <> OLD.state BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('release_state_' || NEW.state, NEW.release_id, NEW.updated_at); END;
CREATE TRIGGER al_production_owner AFTER UPDATE OF state ON release_reservations WHEN NEW.state <> OLD.state BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('production_' || NEW.state, NEW.reservation_id, COALESCE(NEW.released_at, NEW.acquired_at)); END;
CREATE TRIGGER al_production_owner_acquired AFTER INSERT ON release_reservations BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('production_held', NEW.reservation_id, NEW.acquired_at); END;
CREATE TRIGGER al_release_decision AFTER INSERT ON release_decisions BEGIN INSERT INTO authority_log(kind,ref,at) VALUES ('release_decision_' || NEW.decision, NEW.task_id || ':' || NEW.merge_commit_sha, NEW.decided_at); END;
INSERT INTO authority_log(kind,ref,at) VALUES ('schema_v5_baseline', 'migration', 0);
`
