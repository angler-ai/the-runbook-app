-- Legacy first boot did not have an enrollment plan.
ALTER TABLE runbook.instance_bootstrap ADD COLUMN enrollment_hash bytea;
