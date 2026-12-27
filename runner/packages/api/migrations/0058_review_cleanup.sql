CREATE INDEX config_receipt_expiry ON config_receipts(completed_at)
  WHERE response_body IS NOT NULL OR response_etag IS NOT NULL;
CREATE INDEX config_sync_delivered ON config_sync(delivered_at) WHERE delivered_at IS NOT NULL;
-- Only the API's sync queue. No deletion privilege on reviews or replay fences.
GRANT DELETE ON config_sync TO rb_api;
