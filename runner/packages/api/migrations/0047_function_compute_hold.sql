-- Rollback: older runners ignore these nullable columns after function work is drained.
-- Keep the admitted compute allowance for quota checks and crash settlement.
ALTER TABLE ledger_reservations ADD COLUMN function_vcpu_seconds double precision
  CHECK (function_vcpu_seconds BETWEEN 0 AND 310);
ALTER TABLE ledger_reservations ADD COLUMN function_gib_seconds double precision
  CHECK (function_gib_seconds BETWEEN 0 AND 155);
