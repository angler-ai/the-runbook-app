CREATE INDEX CONCURRENTLY IF NOT EXISTS assistant_archive_step ON assistant_calls (('assistant:' || call_id::text));
