CREATE INDEX runner_ready_global ON runbook.runner_ready_steps(ready_at_ms);
CREATE INDEX webhook_pending_global ON runbook.webhook_delivery(next_attempt_at_ms) WHERE state='pending' AND target_kind='url';
CREATE INDEX email_pending_global ON runbook.email_delivery(next_attempt_at_ms) WHERE state='pending';
