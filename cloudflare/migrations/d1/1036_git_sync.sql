CREATE TABLE git_publish_policy (
    org_id TEXT PRIMARY KEY NOT NULL,
    mode TEXT NOT NULL DEFAULT 'required' CHECK (mode IN ('required', 'off')),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    changed_by TEXT,
    changed_at_ms INTEGER
);
-- Split D1 bindings need not have an organization row. An absent policy
-- row on any binding is equivalent to the revision-zero row below.
INSERT INTO git_publish_policy (org_id)
SELECT org_id FROM organization;

ALTER TABLE runbook ADD COLUMN git_import_anchor TEXT;
ALTER TABLE runbook ADD COLUMN git_detached INTEGER NOT NULL DEFAULT 0;
-- expand-only: backfill a new marker from numbered provenance. Older binaries
-- continue reading and writing the original columns.
UPDATE runbook
SET git_detached = 1
WHERE origin = 'ui' AND EXISTS (
    SELECT 1 FROM runbook_version AS v
    WHERE v.runbook_id = runbook.runbook_id AND v.number IS NOT NULL
      AND (v.commit_sha IS NOT NULL OR v.branch IS NOT NULL)
);

CREATE TABLE git_sync_batch (
    org_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'published', 'rejected', 'superseded', 'unchanged')),
    revision INTEGER NOT NULL CHECK (revision > 0),
    policy_revision INTEGER NOT NULL CHECK (policy_revision >= 0),
    -- Allocated under project serialization. CI provenance does not order pushes.
    acceptance_order INTEGER NOT NULL CHECK (acceptance_order > 0),
    target TEXT,
    commit_sha TEXT,
    branch TEXT,
    -- position_key hashes target/ref/commit; it is null without a commit.
    position_key TEXT,
    manifest_digest TEXT NOT NULL,
    retry_of TEXT,
    -- Body references may be cleared by retention. Digest and summary survive.
    manifest_ref TEXT,
    baseline_ref TEXT,
    item_count INTEGER NOT NULL CHECK (item_count BETWEEN 0 AND 500),
    submitted_by_kind TEXT NOT NULL,
    submitted_by TEXT NOT NULL,
    accepted_at_ms INTEGER NOT NULL,
    decided_by TEXT,
    disposition_reason TEXT,
    supersede_cause TEXT CHECK (supersede_cause IN ('new_submission', 'policy_changed', 'catalog_changed')),
    terminal_at_ms INTEGER,
    bodies_expire_at_ms INTEGER,
    PRIMARY KEY (org_id, project_id, batch_id),
    UNIQUE (org_id, project_id, acceptance_order),
    FOREIGN KEY (org_id, project_id, retry_of)
        REFERENCES git_sync_batch (org_id, project_id, batch_id),
    CHECK ((state = 'pending') = (terminal_at_ms IS NULL)),
    CHECK ((state = 'superseded') = (supersede_cause IS NOT NULL))
);
CREATE UNIQUE INDEX git_sync_one_pending ON git_sync_batch (org_id, project_id)
    WHERE state = 'pending';
CREATE UNIQUE INDEX git_sync_initial_position ON git_sync_batch (org_id, project_id, position_key)
    WHERE retry_of IS NULL AND position_key IS NOT NULL;
CREATE UNIQUE INDEX git_sync_one_retry ON git_sync_batch (org_id, project_id, retry_of)
    WHERE retry_of IS NOT NULL;
CREATE INDEX git_sync_position_history ON git_sync_batch (org_id, project_id, position_key, acceptance_order DESC)
    WHERE position_key IS NOT NULL;
CREATE INDEX git_sync_target_history ON git_sync_batch (org_id, project_id, acceptance_order DESC)
    WHERE target IS NOT NULL;
CREATE INDEX git_sync_published_history ON git_sync_batch (org_id, project_id, acceptance_order DESC)
    WHERE state = 'published';
CREATE INDEX git_sync_body_expiry ON git_sync_batch (bodies_expire_at_ms)
    WHERE bodies_expire_at_ms IS NOT NULL;

CREATE TABLE git_sync_item (
    org_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    -- A normalized direct child for target-bearing pushes; otherwise the reported path.
    path TEXT,
    target_path TEXT,
    action TEXT NOT NULL CHECK (action IN ('create', 'update', 'adopt', 'restore', 'archive', 'unchanged')),
    raw_digest TEXT,
    baseline_raw_digest TEXT,
    semantic_hash TEXT,
    snapshot_digest TEXT,
    snapshot_size INTEGER CHECK (snapshot_size >= 0),
    source_ref TEXT,
    baseline_source_ref TEXT,
    pins TEXT,
    diagnostics TEXT,
    expected_catalog TEXT,
    planned_runbook_id TEXT NOT NULL,
    planned_version_id TEXT,
    published_version_id TEXT,
    published_version_number INTEGER CHECK (published_version_number > 0),
    PRIMARY KEY (org_id, project_id, batch_id, slug),
    UNIQUE (org_id, project_id, batch_id, item_id),
    UNIQUE (org_id, project_id, batch_id, target_path),
    FOREIGN KEY (org_id, project_id, batch_id)
        REFERENCES git_sync_batch (org_id, project_id, batch_id) ON DELETE CASCADE,
    CHECK ((published_version_id IS NULL) = (published_version_number IS NULL))
);

CREATE TABLE git_proposal (
    org_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    runbook_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'pr_opened', 'merged', 'closed', 'superseded')),
    -- Content revision is reported by CI. Row revision fences every mutation.
    revision INTEGER NOT NULL CHECK (revision > 0),
    row_revision INTEGER NOT NULL CHECK (row_revision > 0),
    target TEXT NOT NULL,
    base_version_id TEXT,
    git_base TEXT,
    source_ref TEXT,
    source_digest TEXT NOT NULL,
    author_kind TEXT NOT NULL,
    author_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    delivery_intent_revision INTEGER,
    delivery_intent_digest TEXT,
    delivered_revision INTEGER,
    delivered_digest TEXT,
    head_sha TEXT,
    pr_id TEXT,
    pr_url TEXT,
    merge_sha TEXT,
    delivery_error TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    terminal_at_ms INTEGER,
    bodies_expire_at_ms INTEGER,
    PRIMARY KEY (org_id, project_id, proposal_id),
    CHECK ((state IN ('open', 'pr_opened')) = (terminal_at_ms IS NULL)),
    CHECK ((pr_id IS NULL) = (pr_url IS NULL)),
    CHECK ((delivery_intent_revision IS NULL) = (delivery_intent_digest IS NULL)),
    CHECK ((delivered_revision IS NULL) = (delivered_digest IS NULL)),
    CHECK (delivery_intent_revision BETWEEN 1 AND revision),
    CHECK (delivered_revision BETWEEN 1 AND revision)
);
CREATE UNIQUE INDEX git_proposal_one_active ON git_proposal (org_id, project_id, runbook_id)
    WHERE state IN ('open', 'pr_opened');
CREATE INDEX git_proposal_active_target ON git_proposal (org_id, project_id, target, proposal_id)
    WHERE state IN ('open', 'pr_opened');
CREATE INDEX git_proposal_body_expiry ON git_proposal (bodies_expire_at_ms)
    WHERE bodies_expire_at_ms IS NOT NULL;

CREATE TABLE git_audit (
    id INTEGER PRIMARY KEY,
    org_id TEXT NOT NULL,
    project_id TEXT,
    actor_kind TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN (
        'policy_changed', 'accepted', 'unchanged', 'approved', 'published',
        'rejected', 'superseded', 'target_changed', 'detached', 'detached_published',
        'proposal_created', 'proposal_updated', 'delivery_intent', 'delivery_reported',
        'proposal_merged', 'proposal_closed', 'proposal_superseded', 'replay_receipt'
    )),
    batch_id TEXT,
    proposal_id TEXT,
    runbook_id TEXT,
    commit_sha TEXT,
    branch TEXT,
    disposition TEXT,
    reason TEXT,
    details TEXT,
    -- Compact replay identity for the project lifetime. A split shard
    -- without an organization row cannot use directory_request's FK.
    receipt_principal TEXT,
    receipt_operation TEXT,
    receipt_key TEXT,
    receipt_payload_digest TEXT,
    receipt_result TEXT,
    occurred_at_ms INTEGER NOT NULL,
    CHECK (action <> 'replay_receipt' OR (
        project_id IS NOT NULL AND receipt_principal IS NOT NULL
        AND receipt_operation IS NOT NULL AND receipt_key IS NOT NULL
        AND receipt_payload_digest IS NOT NULL AND receipt_result IS NOT NULL
    ))
);
CREATE UNIQUE INDEX git_audit_replay_key
    ON git_audit (org_id, project_id, receipt_principal, receipt_operation, receipt_key)
    WHERE action = 'replay_receipt';
CREATE INDEX git_audit_project_history ON git_audit (org_id, project_id, id DESC);
CREATE INDEX git_audit_policy_history ON git_audit (org_id, id DESC)
    WHERE project_id IS NULL;
