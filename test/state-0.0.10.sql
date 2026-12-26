-- state.db as Ilson 0.0.10 (commit 682ea51) wrote it, with synthetic rows. Made by running that code.
-- @ROOT@, @ROOTJSON@, @DEV@ and @INO@ stand for one project folder. Never edit this file to match newer code:
-- it is what an installed home holds.
CREATE TABLE clients (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, redirects TEXT NOT NULL,
          method TEXT NOT NULL, secret_hash TEXT
        );
CREATE TABLE connections (
          id TEXT PRIMARY KEY, client TEXT NOT NULL REFERENCES clients,
          label TEXT NOT NULL, ceiling TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
          activated INTEGER NOT NULL DEFAULT 0
        );
CREATE TABLE attempts (
          attempt_hash TEXT PRIMARY KEY, display_hash TEXT NOT NULL UNIQUE,
          client TEXT NOT NULL REFERENCES clients ON DELETE CASCADE, redirect TEXT NOT NULL,
          state TEXT, challenge TEXT NOT NULL, remote TEXT NOT NULL, created INTEGER NOT NULL,
          expires INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
          connection TEXT REFERENCES connections, code_hash TEXT UNIQUE
        );
CREATE TABLE tokens (
          token_hash TEXT PRIMARY KEY, connection TEXT NOT NULL REFERENCES connections,
          kind TEXT NOT NULL, expires INTEGER NOT NULL
        );
CREATE INDEX expiry ON tokens(expires);
CREATE INDEX owner ON tokens(connection);
CREATE TABLE flags (name TEXT PRIMARY KEY);
CREATE TABLE numbers (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE issuer (id INTEGER PRIMARY KEY CHECK(id=1), origin TEXT NOT NULL);
CREATE INDEX client_connections ON connections(client);
CREATE INDEX activation_attempts ON attempts(connection);
CREATE TABLE grants (
          connection TEXT NOT NULL REFERENCES connections, agent TEXT NOT NULL
            CHECK(length(agent) BETWEEN 1 AND 40 AND agent NOT GLOB '*[^a-z0-9-]*'),
          root TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL, write INTEGER NOT NULL,
          commands TEXT NOT NULL CHECK(commands IN ('none','named','all')), programs TEXT NOT NULL,
          created INTEGER NOT NULL, expires INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0, reason TEXT,
          journal INTEGER NOT NULL DEFAULT 0 CHECK(journal IN (-1,0,1)), PRIMARY KEY(connection,agent)
        ) STRICT;
CREATE TABLE router (
          id INTEGER PRIMARY KEY CHECK(id=1), boot TEXT NOT NULL, pid INTEGER NOT NULL,
          started INTEGER NOT NULL, heartbeat INTEGER NOT NULL, completed INTEGER NOT NULL,
          workers INTEGER NOT NULL, ended INTEGER NOT NULL,
          seen INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0
        ) STRICT;
CREATE TABLE execution_policy (connection TEXT PRIMARY KEY REFERENCES connections, settings TEXT NOT NULL, edition INTEGER NOT NULL, journal INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE policy_approvals (
  id TEXT PRIMARY KEY CHECK (length(id) = 43),
  connection TEXT NOT NULL,
  epoch TEXT NOT NULL,
  binding TEXT NOT NULL,
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','approved','denied')),
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  UNIQUE (connection, binding)
) STRICT;
CREATE INDEX policy_approvals_expires ON policy_approvals (expires);
CREATE TABLE connection_sync (connection TEXT PRIMARY KEY REFERENCES connections, settings TEXT NOT NULL) STRICT;
CREATE TABLE project_guidance (
    id TEXT PRIMARY KEY, connection TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    path TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','allow','ignore')),
    updated INTEGER NOT NULL, UNIQUE(connection,path)) STRICT;
CREATE TABLE grant_stops (
    connection TEXT NOT NULL, agent TEXT NOT NULL, requested INTEGER NOT NULL, since INTEGER NOT NULL,
    boot TEXT, acked INTEGER NOT NULL DEFAULT 0, ack_boot TEXT, drained INTEGER NOT NULL DEFAULT 0,
    uncertain INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(connection, agent)) STRICT;
CREATE TABLE connection_cleanup (id TEXT PRIMARY KEY) STRICT;
CREATE TABLE managed_bindings (
  run_id TEXT PRIMARY KEY CHECK (length(run_id) BETWEEN 1 AND 128),
  parent_run_id TEXT CHECK (parent_run_id IS NULL OR (length(parent_run_id) BETWEEN 1 AND 128 AND parent_run_id <> run_id)),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  parent_relation TEXT CHECK (parent_relation IS NULL OR parent_relation='replacement'),
  grant_digest TEXT NOT NULL CHECK(length(grant_digest)=64),
  resume_epoch INTEGER NOT NULL,
  budget_digest TEXT NOT NULL CHECK(length(budget_digest)=64),
  verifier_epoch INTEGER,
  verifier_ref TEXT,
  verifier_generation TEXT,
  spec_ref TEXT,
  required_checks TEXT NOT NULL CHECK(json_valid(required_checks)),
  trusted_verifiers TEXT NOT NULL CHECK(json_valid(trusted_verifiers)),
  local_spec_digest TEXT,
  session_attempt TEXT,
  exchange_connection TEXT,
  exchange_agent TEXT,
  exchange_generation TEXT,
  exchange_epoch INTEGER,
  exchange_dir TEXT,
  connection TEXT NOT NULL REFERENCES connections(id),
  worker_agent TEXT NOT NULL CHECK (length(worker_agent) BETWEEN 1 AND 40 AND worker_agent NOT GLOB '*[^a-z0-9-]*'),
  verifier_connection TEXT REFERENCES connections(id),
  verifier_agent TEXT CHECK (verifier_agent IS NULL OR (length(verifier_agent) BETWEEN 1 AND 40 AND verifier_agent NOT GLOB '*[^a-z0-9-]*')),
  verifier_detached INTEGER NOT NULL DEFAULT 0 CHECK (verifier_detached IN (0, 1)),
  generation TEXT NOT NULL CHECK (length(generation) BETWEEN 1 AND 128),
  mode TEXT NOT NULL CHECK (mode IN ('mcp', 'pi_bridge')),
  verify_mode TEXT NOT NULL CHECK (verify_mode IN ('required', 'optional', 'none')),
  spec_hash TEXT CHECK (verify_mode <> 'required' OR (spec_hash IS NOT NULL AND length(spec_hash) = 64)),
  deadline INTEGER NOT NULL CHECK (deadline > 0),
  status TEXT NOT NULL CHECK (status IN (
    'bound', 'running', 'awaiting_approval', 'awaiting_decision',
    'review_candidate', 'blocked', 'interrupted', 'uncertain', 'completed', 'revoked'
  )),
  -- Pinned once. A different private directory cannot start another history.
  session_dir_real TEXT,
  session_file TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((parent_run_id IS NULL) = (parent_relation IS NULL)),
  CHECK (verifier_detached=0 OR (verifier_connection IS NULL AND status IN ('blocked','completed','revoked'))),
  CHECK ((verifier_connection IS NULL) = (verifier_agent IS NULL)),
  CHECK (verifier_connection IS NULL OR verifier_connection <> connection),
  CHECK (
    verify_mode = 'none'
    OR verifier_connection IS NOT NULL
    OR (verifier_detached = 1 AND status IN ('blocked', 'completed', 'revoked'))
  ),
  CHECK ((session_dir_real IS NULL) = (session_file IS NULL))
) STRICT;
CREATE UNIQUE INDEX managed_bindings_single_replacement
  ON managed_bindings(parent_run_id) WHERE parent_relation='replacement';
CREATE UNIQUE INDEX managed_bindings_active_worker
  ON managed_bindings(connection, worker_agent)
  WHERE status NOT IN ('completed', 'revoked');
CREATE INDEX managed_bindings_verifier_conn
  ON managed_bindings(verifier_connection)
  WHERE verifier_connection IS NOT NULL;
CREATE TABLE managed_budgets (
  run_id TEXT PRIMARY KEY REFERENCES managed_bindings(run_id),
  parent_run_id TEXT,
  scope_hash TEXT CHECK (scope_hash IS NULL OR length(scope_hash) = 64),
  generation TEXT NOT NULL CHECK (length(generation) BETWEEN 1 AND 128),
  initial_follow_ups INTEGER NOT NULL CHECK (initial_follow_ups >= 0),
  initial_review_cap INTEGER NOT NULL CHECK (initial_review_cap IN (0, 1)),
  initial_check_cap INTEGER NOT NULL CHECK (initial_check_cap >= 0),
  initial_deadline INTEGER NOT NULL CHECK (initial_deadline > 0),
  effective_deadline INTEGER NOT NULL CHECK (effective_deadline > 0 AND effective_deadline <= initial_deadline),
  follow_ups_used INTEGER NOT NULL DEFAULT 0 CHECK (follow_ups_used >= 0 AND follow_ups_used <= initial_follow_ups),
  reviews_used INTEGER NOT NULL DEFAULT 0 CHECK (reviews_used >= 0 AND reviews_used <= initial_review_cap),
  checks_used INTEGER NOT NULL DEFAULT 0 CHECK (checks_used >= 0 AND (initial_check_cap IS NULL OR checks_used <= initial_check_cap)),
  last_attempt_id TEXT NOT NULL CHECK (length(last_attempt_id) BETWEEN 1 AND 128),
  uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0, 1)),
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE managed_budget_deductions (
  request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 160),
  run_id TEXT NOT NULL REFERENCES managed_budgets(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (kind IN ('follow_up', 'review', 'check', 'legacy_review_sync', 'uncertain_mark')),
  delta INTEGER NOT NULL CHECK (delta >= 0),
  base_revision TEXT,
  input_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX managed_budget_deductions_run
  ON managed_budget_deductions(run_id, created_at);
CREATE TABLE managed_resume_requests (
  request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 160),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  expected_attempt_id TEXT NOT NULL CHECK (length(expected_attempt_id) BETWEEN 1 AND 128),
  new_attempt_id TEXT NOT NULL CHECK (length(new_attempt_id) BETWEEN 1 AND 128),
  decision_ref TEXT NOT NULL UNIQUE,
  reason TEXT NOT NULL CHECK (reason IN (
    'interruption_cleared', 'explicit_uncertain_resume', 'decision_resolved', 'follow_up_approved'
  )),
  explicit_ack INTEGER NOT NULL DEFAULT 0 CHECK (explicit_ack IN (0, 1)),
  created_at INTEGER NOT NULL,
  CHECK (new_attempt_id <> expected_attempt_id),
  UNIQUE (run_id, new_attempt_id)
) STRICT;
CREATE TABLE managed_checks (
  request_id TEXT NOT NULL UNIQUE CHECK(length(request_id) BETWEEN 1 AND 160),
  logical_check_id TEXT NOT NULL,
  check_no INTEGER NOT NULL CHECK(check_no>0),
  verifier_generation TEXT NOT NULL,
  verifier_ref TEXT NOT NULL,
  journal_path_sha256 TEXT NOT NULL,
  journal_identity TEXT NOT NULL,
  check_args_json TEXT NOT NULL CHECK(json_valid(check_args_json)),
  build_args_json TEXT CHECK(build_args_json IS NULL OR json_valid(build_args_json)),
  check_id TEXT PRIMARY KEY CHECK (length(check_id) BETWEEN 1 AND 128),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  submission_id TEXT NOT NULL CHECK (length(submission_id) BETWEEN 1 AND 128),
  submission_root_digest TEXT NOT NULL CHECK (length(submission_root_digest) = 64),
  verifier_connection_key TEXT NOT NULL CHECK (length(verifier_connection_key) = 12),
  verifier_agent TEXT NOT NULL CHECK (length(verifier_agent) BETWEEN 1 AND 40),
  check_spec_hash TEXT NOT NULL CHECK (length(check_spec_hash) = 64),
  check_op TEXT NOT NULL CHECK (length(check_op) BETWEEN 1 AND 256),
  expected_check_fingerprint TEXT NOT NULL CHECK (length(expected_check_fingerprint) = 64),
  check_job TEXT,
  build_op TEXT CHECK (build_op IS NULL OR length(build_op) BETWEEN 1 AND 256),
  expected_build_fingerprint TEXT CHECK (expected_build_fingerprint IS NULL OR length(expected_build_fingerprint) = 64),
  build_job TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'prepared', 'running', 'passed', 'failed', 'missing', 'blocked', 'interrupted', 'awaiting_decision'
  )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, attempt_id, submission_id, check_spec_hash, logical_check_id, check_no),
  UNIQUE (run_id, attempt_id, check_op)
) STRICT;
CREATE INDEX managed_checks_active
  ON managed_checks(run_id, attempt_id)
  WHERE status IN ('prepared', 'running');
CREATE TABLE verification_receipts (
  receipt_id TEXT PRIMARY KEY CHECK (length(receipt_id) = 64),
  check_id TEXT NOT NULL UNIQUE REFERENCES managed_checks(check_id),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  submission_id TEXT NOT NULL CHECK (length(submission_id) BETWEEN 1 AND 128),
  submission_root_digest TEXT NOT NULL CHECK (length(submission_root_digest) = 64),
  verifier_connection_key TEXT NOT NULL CHECK (length(verifier_connection_key) = 12),
  verifier_agent TEXT NOT NULL CHECK (length(verifier_agent) BETWEEN 1 AND 40),
  check_spec_hash TEXT NOT NULL CHECK (length(check_spec_hash) = 64),
  check_op TEXT NOT NULL,
  check_job TEXT,
  check_fingerprint TEXT NOT NULL CHECK (length(check_fingerprint) = 64),
  build_op TEXT,
  build_job TEXT,
  build_fingerprint TEXT CHECK (build_fingerprint IS NULL OR length(build_fingerprint) = 64),
  revision TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN (
    'passed', 'failed', 'missing', 'blocked', 'interrupted', 'awaiting_decision'
  )),
  coverage_json TEXT NOT NULL CHECK (json_valid(coverage_json)),
  verified_at INTEGER NOT NULL
) STRICT;
CREATE INDEX verification_receipts_run
  ON verification_receipts(run_id, attempt_id, verified_at DESC);
CREATE TABLE host_events_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  event_id TEXT NOT NULL UNIQUE CHECK (length(event_id) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (kind IN (
    'approval_requested', 'approval_resolved', 'decision_needed', 'review_candidate',
    'follow_up_recommended', 'blocked', 'budget_exhausted', 'execution_interrupted'
  )),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(CAST(payload_json AS BLOB))<=4096),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  created_at INTEGER NOT NULL,
  acked_at INTEGER,
  dedupe_key TEXT,
  gap INTEGER NOT NULL DEFAULT 0 CHECK(gap IN (0,1)),
  conflict INTEGER NOT NULL DEFAULT 0 CHECK (conflict IN (0, 1)),
  UNIQUE (run_id, attempt_id, dedupe_key),
  UNIQUE (run_id, attempt_id, seq)
) STRICT;
CREATE INDEX host_events_unacked
  ON host_events_outbox(run_id, attempt_id, seq) WHERE acked_at IS NULL;
CREATE TABLE managed_command_receipts (
  request_id TEXT PRIMARY KEY CHECK (length(request_id) BETWEEN 1 AND 160),
  command TEXT NOT NULL CHECK (command IN (
    'managed-bind', 'managed-resume', 'managed-unbind',
    'managed-decision', 'verify-prepare', 'verify-finalize'
  )),
  run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 128),
  input_sha256 TEXT NOT NULL CHECK (length(input_sha256) = 64),
  response_json TEXT NOT NULL CHECK (json_valid(response_json)),
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE managed_attempts (
  attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_seq>=0),
  prior_json TEXT CHECK(prior_json IS NULL OR json_valid(prior_json)),
  exchange_path_key TEXT UNIQUE, exchange_grant_key TEXT UNIQUE
) STRICT;
CREATE TABLE managed_activity (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL, boot TEXT NOT NULL, monitor_key TEXT
) STRICT;
CREATE TABLE managed_acceptance (
  query_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL, proof_json TEXT NOT NULL CHECK(json_valid(proof_json)),
  status TEXT NOT NULL CHECK(status IN ('pending','cancel_requested','cancelled','completed','accepted_unsettled')),
  acceptance_id TEXT UNIQUE
) STRICT;
CREATE UNIQUE INDEX managed_acceptance_lock ON managed_acceptance(run_id)
  WHERE status IN ('pending','cancel_requested');
CREATE TABLE managed_approval_refs (
  approval_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES managed_bindings(run_id),
  attempt_id TEXT NOT NULL, approval_ref TEXT UNIQUE NOT NULL, outcome TEXT
) STRICT;
CREATE TABLE managed_retired_ids (
  digest TEXT PRIMARY KEY
) STRICT;
CREATE TABLE host_event_losses (
  loss_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  first_seq INTEGER NOT NULL CHECK(first_seq>0), last_seq INTEGER NOT NULL CHECK(last_seq>=first_seq),
  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)), events_digest TEXT NOT NULL,
  discarded_at INTEGER NOT NULL, UNIQUE(run_id,attempt_id,first_seq)
) STRICT;
CREATE TABLE manager_tasks (
              key TEXT PRIMARY KEY, ref TEXT, generation TEXT, connection TEXT, agent TEXT, tool TEXT, target TEXT,
              started INTEGER, ended INTEGER, result TEXT, requested INTEGER DEFAULT 0
            ) STRICT;
CREATE TABLE manager_epoch (id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT) STRICT;
INSERT INTO clients (id,name,redirects,method,secret_hash) VALUES ('00000000-0000-4000-8000-000000000009','ChatGPT','["https://chatgpt.com/connector/callback"]','none',NULL);
INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000009','manual','{"folders":[{"path":"@ROOTJSON@","dev":"@DEV@","ino":"@INO@"}],"write":true,"commands":"all","programs":[]}',0,1);
INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000009','policy','{"folders":[{"path":"@ROOTJSON@","dev":"@DEV@","ino":"@INO@"}],"write":true,"commands":"all","programs":[]}',0,1);
INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES ('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000009','work','{"folders":[{"path":"@ROOTJSON@","dev":"@DEV@","ino":"@INO@"}],"write":true,"commands":"all","programs":[]}',0,1);
INSERT INTO connections (id,client,label,ceiling,revoked,activated) VALUES ('00000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000009','gone','{"folders":[{"path":"@ROOTJSON@","dev":"@DEV@","ino":"@INO@"}],"write":true,"commands":"all","programs":[]}',1,1);
INSERT INTO tokens (token_hash,connection,kind,expires) VALUES ('Ro4OyTt3hO_mQRcZjgjdor9qm4q8abSNTyGeNhuLJYY','00000000-0000-4000-8000-000000000001','access',253402300798999);
INSERT INTO tokens (token_hash,connection,kind,expires) VALUES ('TDHhEC_W75LXAbrLHrtDVkf84LxNLtIGYfjMeWYYRko','00000000-0000-4000-8000-000000000001','refresh',253402300798999);
INSERT INTO tokens (token_hash,connection,kind,expires) VALUES ('FreeYIFZnCtEt2hobFnHOWhUiTuHt3g_fsg4draa4zg','00000000-0000-4000-8000-000000000002','access',253402300798999);
INSERT INTO tokens (token_hash,connection,kind,expires) VALUES ('y82JmJ4GRCEOQJ0M3Qq9AEBdo4kUlFOoxC4cgGdxhJs','00000000-0000-4000-8000-000000000002','refresh',253402300798999);
INSERT INTO tokens (token_hash,connection,kind,expires) VALUES ('r3XT1w7n8AWL9jQ_WTWRKR0-8XO39nNnkM9sv8Hkvwc','00000000-0000-4000-8000-000000000003','access',253402300798999);
INSERT INTO tokens (token_hash,connection,kind,expires) VALUES ('oScGvU0XcJQrcejz9f9XpjPSkAWKO10apJy8CI2c8O4','00000000-0000-4000-8000-000000000003','refresh',253402300798999);
INSERT INTO flags (name) VALUES ('lasting:00000000-0000-4000-8000-000000000001/main');
INSERT INTO flags (name) VALUES ('full:00000000-0000-4000-8000-000000000001/main');
INSERT INTO numbers (name,value) VALUES ('stop',0);
INSERT INTO numbers (name,value) VALUES ('wall:00000000-0000-4000-8000-000000000003/worker',1797892806104);
INSERT INTO numbers (name,value) VALUES ('tick:00000000-0000-4000-8000-000000000003/worker',41961780);
INSERT INTO numbers (name,value) VALUES ('deadline:00000000-0000-4000-8000-000000000003/worker',45561767);
INSERT INTO issuer (id,origin) VALUES (1,'https://example.com');
INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires,ended,reason,journal) VALUES ('00000000-0000-4000-8000-000000000001','main','@ROOT@','@DEV@','@INO@',1,'all','[]',1797900000000,253402300799000,0,NULL,0);
INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires,ended,reason,journal) VALUES ('00000000-0000-4000-8000-000000000001','old','@ROOT@','@DEV@','@INO@',0,'none','[]',1797900000000,1797903600000,1,'ended by owner',0);
INSERT INTO grants (connection,agent,root,dev,ino,write,commands,programs,created,expires,ended,reason,journal) VALUES ('00000000-0000-4000-8000-000000000003','worker','@ROOT@','@DEV@','@INO@',0,'none','[]',1797892806092,1797896406092,0,NULL,0);
INSERT INTO execution_policy (connection,settings,edition,journal) VALUES ('00000000-0000-4000-8000-000000000002','{"sandbox":"danger-full-access","approval":"on-request","projects":[{"path":"@ROOTJSON@","dev":"@DEV@","ino":"@INO@","trusted":true}],"drives":[],"agent":"policy-0123456789ab","epoch":"00000000-0000-4000-8000-000000000008"}',1,0);
INSERT INTO policy_approvals (id,connection,epoch,binding,agent,tool,reason,detail,state,created,expires) VALUES ('oSsjsGMuTBNp-P-c6NGwpSKbopblQUcBtyMX-F2-Hi4','00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000008','H4ygVJGBxUMTGa-30YGF_-PqALLYT8UN9KpJjT1qfTg','policy-0123456789ab','pc_exec','command','{
  "command": "example"
}','pending',1797900000000,1797900300000);
INSERT INTO connection_sync (connection,settings) VALUES ('00000000-0000-4000-8000-000000000002','{"skillMode":"off","mcpMode":"custom","excludeSkills":[],"excludeMcp":["example"]}');
INSERT INTO project_guidance (id,connection,path,digest,state,updated) VALUES ('afd64e41-4769-414d-a2d8-fbda67c8f469','00000000-0000-4000-8000-000000000002','@ROOT@\AGENTS.md','g8povmInry_rFfInSF7Riv-OyumUFqS9bfO-G16AWbQ','pending',1797900000000);
INSERT INTO grant_stops (connection,agent,requested,since,boot,acked,ack_boot,drained,uncertain) VALUES ('00000000-0000-4000-8000-000000000001','old',1,1797900000000,NULL,0,NULL,0,0);
INSERT INTO connection_cleanup (id) VALUES ('00000000-0000-4000-8000-0000000000aa');
INSERT INTO managed_bindings (run_id,parent_run_id,attempt_id,parent_relation,grant_digest,resume_epoch,budget_digest,verifier_epoch,verifier_ref,verifier_generation,spec_ref,required_checks,trusted_verifiers,local_spec_digest,session_attempt,exchange_connection,exchange_agent,exchange_generation,exchange_epoch,exchange_dir,connection,worker_agent,verifier_connection,verifier_agent,verifier_detached,generation,mode,verify_mode,spec_hash,deadline,status,session_dir_real,session_file,created_at,updated_at) VALUES ('run',NULL,'attempt',NULL,'d137327ad32687b7bb94514803beba91f8d5c7520a1ed8b3e3e851138b3fe247',0,'befcb3978b705900592b56f22e707b104c8e81a4d0a9ff7f849a61544ca2e28c',NULL,NULL,NULL,NULL,'[]','[]',NULL,NULL,NULL,NULL,NULL,NULL,NULL,'00000000-0000-4000-8000-000000000003','worker',NULL,NULL,0,'legacy:0','mcp','none',NULL,1797895806094,'awaiting_decision',NULL,NULL,1797892806095,1797892806104);
INSERT INTO managed_budgets (run_id,parent_run_id,scope_hash,generation,initial_follow_ups,initial_review_cap,initial_check_cap,initial_deadline,effective_deadline,follow_ups_used,reviews_used,checks_used,last_attempt_id,uncertain,closed,created_at,updated_at) VALUES ('run',NULL,NULL,'legacy:0',1,1,1,1797895806094,1797895806094,0,0,0,'attempt',0,0,1797892806095,1797892806095);
INSERT INTO host_events_outbox (id,run_id,attempt_id,seq,event_id,kind,payload_json,payload_sha256,created_at,acked_at,dedupe_key,gap,conflict) VALUES (1,'run','attempt',1,'evt_8a3917c084a708c10df6c623','decision_needed','{"reasonCode":"ambiguous_scope"}','0bfb318f3850e1230878da7f6736de4b6c07c7bc5043578245d0c7d160b085dd',1797892806104,NULL,NULL,0,0);
INSERT INTO managed_command_receipts (request_id,command,run_id,attempt_id,input_sha256,response_json,created_at) VALUES ('bind','managed-bind','run','attempt','b7eda803ac25f12696f4c8708ea73b1679c7c38d5733d711f54a77c2c8def471','{"attemptId":"attempt","effectiveDeadline":1797895806094,"grantGenerationDigest":"d137327ad32687b7bb94514803beba91f8d5c7520a1ed8b3e3e851138b3fe247","ok":true,"remainingChecks":1,"remainingFollowUps":1,"remainingReviews":1,"runId":"run","status":"bound"}',1797892806095);
INSERT INTO managed_command_receipts (request_id,command,run_id,attempt_id,input_sha256,response_json,created_at) VALUES ('decision','managed-decision','run','attempt','b2edc9d444e3de1d0b5bce1df57175ffbc90d0bf6cb15799e732cfda381422a2','{"attemptId":"attempt","emittedEventId":"evt_8a3917c084a708c10df6c623","ok":true,"runId":"run","status":"awaiting_decision"}',1797892806104);
INSERT INTO managed_attempts (attempt_id,run_id,last_seq,prior_json,exchange_path_key,exchange_grant_key) VALUES ('attempt','run',1,NULL,NULL,NULL);
INSERT INTO manager_epoch (id,generation) VALUES (1,'RQm-sKtAHXH6SlzZSlXJp08TMyd2rkAZxb_EwgBRV_8');
CREATE TRIGGER revoke_grants AFTER UPDATE OF revoked ON connections WHEN NEW.revoked
        BEGIN
          UPDATE grants SET ended=1, reason='connection revoked' WHERE connection=NEW.id AND NOT ended;
        END;
PRAGMA user_version=5;
