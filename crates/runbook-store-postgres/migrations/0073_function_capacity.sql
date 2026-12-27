-- Empty scope is the installation ceiling. Other rows are exact tenant pairs.
CREATE TABLE runbook.function_capacity (
 org_id text NOT NULL, project_id text NOT NULL, slots integer NOT NULL CHECK(slots>0),
 PRIMARY KEY(org_id,project_id), CHECK ((org_id='')=(project_id=''))
);
CREATE TABLE runbook.function_queue (
 org_id text NOT NULL, project_id text NOT NULL, work_id text NOT NULL,
 execution_id text, ticket bigserial NOT NULL, seen_ms bigint NOT NULL, active boolean NOT NULL DEFAULT false,
 PRIMARY KEY(org_id,project_id,work_id)
);
CREATE INDEX function_queue_order ON runbook.function_queue(ticket) WHERE NOT active;
-- Only the worker holding a live lease can replay the matching claim request.
-- Column additions deferred to 0085, after indexes on existing tables.
