-- Widen the level check atomically. Every previous level remains valid.
ALTER TABLE ledger_buckets
  ADD CONSTRAINT ledger_buckets_all_levels CHECK
    (level IN ('step','run','agent','project','group','environment','org','assistant','assistant_user')) NOT VALID,
  DROP CONSTRAINT ledger_buckets_level_check;

-- A durable single-use ID even for a refused call. No prompts or credentials.
CREATE TABLE assistant_calls (
  call_id uuid PRIMARY KEY,
  group_id text NOT NULL,
  user_key text NOT NULL,
  caps jsonb NOT NULL,
  provider text NOT NULL DEFAULT '',
  model text NOT NULL DEFAULT '',
  reservation_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed boolean NOT NULL DEFAULT false
);
GRANT SELECT, INSERT, UPDATE ON assistant_calls TO rb_scheduler;

-- The vault selects the model and its prices from the signed profile ID.
GRANT SELECT (models) ON providers TO rb_vault;
GRANT SELECT (options) ON profiles TO rb_vault;

-- Reconciliation remains available after live usage is archived.
GRANT SELECT (step_run_id, cost_usd, input_tokens, output_tokens, cached_tokens)
  ON runner_archive_daily_usage TO rb_scheduler;
