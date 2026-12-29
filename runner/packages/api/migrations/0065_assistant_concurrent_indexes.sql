CREATE INDEX CONCURRENTLY IF NOT EXISTS assistant_archive_usage ON runner_archive_daily_usage(step_run_id) WHERE step_run_id LIKE 'assistant:%';
