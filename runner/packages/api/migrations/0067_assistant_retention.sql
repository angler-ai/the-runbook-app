-- Keep a minimal receipt alongside the permanent daily totals. Personal
-- budget keys, caps and timestamps belong only to live and archived detail.
CREATE TABLE assistant_call_receipts (
  call_id uuid PRIMARY KEY,
  reservation_id text,
  provider text NOT NULL,
  model text NOT NULL,
  effort text,
  max_output_tokens bigint,
  cache_write_tokens bigint NOT NULL
);
GRANT SELECT, DELETE ON assistant_calls TO rb_api;
GRANT INSERT ON assistant_call_receipts TO rb_api;
GRANT SELECT ON assistant_call_receipts TO rb_scheduler;
