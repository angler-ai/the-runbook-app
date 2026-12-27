CREATE INDEX runner_config_receipt_expiry ON runbook.runner_config_receipts(completed_at_ms)
    WHERE response_body IS NOT NULL;
