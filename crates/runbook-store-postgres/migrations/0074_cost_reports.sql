CREATE TABLE runbook.cost_report_settings(
 org_id text COLLATE "C" PRIMARY KEY REFERENCES runbook.organization ON DELETE CASCADE,
 channel text NOT NULL, cadence text NOT NULL, zone text NOT NULL,
 alert boolean NOT NULL, multiplier double precision NOT NULL, minimum_usd double precision NOT NULL,
 last_error text, failed_at_ms bigint, sent_at_ms bigint,
 due_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cost_report_due ON runbook.cost_report_settings(due_at,org_id)
 WHERE channel<>'' AND (alert OR cadence<>'off');
CREATE TABLE runbook.cost_report_delivery(
 org_id text COLLATE "C" REFERENCES runbook.organization ON DELETE CASCADE,
 local_day date NOT NULL, kind text NOT NULL, attempts integer NOT NULL DEFAULT 1, retry_at timestamptz, PRIMARY KEY(org_id,local_day,kind)
);
