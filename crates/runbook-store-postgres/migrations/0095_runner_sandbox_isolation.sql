-- Reported by Kubernetes runners: gvisor or standard.
ALTER TABLE runbook.runner_runners ADD COLUMN sandbox_isolation text;
