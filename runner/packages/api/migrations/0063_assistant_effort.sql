-- Keep the effective profile effort for reconciliation after a profile edit.
ALTER TABLE assistant_calls ADD COLUMN effort text CHECK (effort IN ('low', 'medium', 'high'));
