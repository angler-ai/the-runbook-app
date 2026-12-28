-- $1/$2 tenant, $3 function ID, $4 name, $5 webhook authorization,
-- $6 private draft owner, $7 start, $8 status, $9 version, $10 runbook,
-- $11 detail ID, $12 maximum rows. No evidence leaves PostgreSQL for a list.
WITH pins AS (
    SELECT version_id,node_id,ordinal FROM runbook.function_pin
    WHERE org_id=$1 AND project_id=$2 AND function_id=$3
    UNION ALL
    SELECT d.version_id,f.key,(f.value->>'version')::bigint
    FROM runbook.draft_test d CROSS JOIN LATERAL json_each(d.function_pins::json) f
    WHERE d.org_id=$1 AND d.project_id=$2 AND f.value->>'function_id'=$3
), steps AS (
    SELECT e.execution_id,e.runbook_id,b.slug,p.ordinal,s->>'step_run_id' AS sr,
           s->>'path' AS path,s->>'status' AS state,
           CASE WHEN d.execution_id IS NULL THEN 'runbook' ELSE 'draft' END AS source
    FROM pins p JOIN runbook.execution_start x ON x.org_id=$1 AND x.project_id=$2
        AND runbook.function_run_version(x.body)=p.version_id
    JOIN runbook.execution e USING(execution_id)
    JOIN runbook.runbook b ON b.runbook_id=e.runbook_id AND b.org_id=$1 AND b.project_id=$2
    LEFT JOIN runbook.draft_test d ON d.execution_id=e.execution_id
    CROSS JOIN LATERAL json_array_elements(replace(e.projection, '\u0000', '\ufffd')::json->'steps') s
    WHERE ($10::text IS NULL OR $10=b.slug OR $10=b.runbook_id)
      -- Exclude old executions before expanding the projection. On detail
      -- reads the step index narrows the scan to one execution.
      AND (e.completed_at_ms IS NULL OR e.completed_at_ms >= $7)
      AND ($11::text IS NULL OR e.execution_id=(
          SELECT execution_id FROM runbook.step_run_index
          WHERE org_id=$1 AND project_id=$2 AND step_run_id=split_part($11,'-',1)))
      AND ($11 IS NULL OR s->>'step_run_id'=split_part($11,'-',1))
      AND (d.execution_id IS NULL OR d.expires_at_ms>extract(epoch FROM now())*1000)
      AND s->'runner'->'function' IS NOT NULL
      AND ($9::text IS NULL OR p.ordinal::text=$9)
      -- Nested steps end in .step after a foreach key or a loop turn.
      AND (s->>'path'=p.node_id OR right(s->>'path',length(p.node_id)+1)='.'||p.node_id)
), history AS NOT MATERIALIZED (
    -- Keep the (execution_id, seq) lookup on both sides of an attempt.
    -- Strings in the original events can contain escaped NULs (see 0083).
    -- Match the raw text for the step ID before parsing any event.
    SELECT execution_id,seq,function_exit_code,body,
           replace(body, '\u0000', '\ufffd')::json AS envelope
    FROM runbook.execution_event
), attempts AS (
    SELECT s.*,a.* FROM steps s CROSS JOIN LATERAL (
        SELECT seq,(envelope->>'at_ms')::bigint AS started,
               row_number() OVER (ORDER BY seq) AS attempt
        FROM history
        WHERE execution_id=s.execution_id AND strpos(body,s.sr)>0
          AND strpos(body,'Claimed"')>0 AND envelope#>>'{event,step_run_id}'=s.sr
          AND envelope#>>'{event,type}' IN ('StepClaimed','FunctionRecoveryClaimed')
    ) a WHERE a.started >= $7
), runs AS (
    SELECT a.sr||'-'||a.seq AS id,a.started AS at_ms,a.ordinal AS version,a.source,
           coalesce(f.status,CASE WHEN a.state='claimed' THEN 'running' ELSE a.state END) AS status,
           a.attempt,f.function_exit_code AS exit_code,f.ended-a.started AS duration_ms,
           a.execution_id,a.runbook_id,a.slug AS runbook,a.sr AS step_run_id,a.path AS step,
           NULL::text AS inputs,NULL::text AS outcome
    FROM attempts a LEFT JOIN LATERAL (
        SELECT function_exit_code,(envelope->>'at_ms')::bigint AS ended,
               coalesce(envelope#>>'{event,report,status}', envelope#>>'{event,status}',
               CASE envelope#>>'{event,type}' WHEN 'StepClaimExpired' THEN 'expired'
                    WHEN 'TaskDeadlineElapsed' THEN 'timed_out' ELSE 'cancelled' END) AS status
        FROM history
        WHERE execution_id=a.execution_id AND seq>a.seq AND strpos(body,a.sr)>0 AND envelope#>>'{event,step_run_id}'=a.sr
          AND envelope#>>'{event,type}' IN ('StepReported','FunctionTransientReported',
              'StepClaimExpired','StepClaimReleased','StepCompleted','TaskDeadlineElapsed')
        ORDER BY seq LIMIT 1
    ) f ON true
    UNION ALL
    SELECT i.invocation_id||'-'||coalesce(a.generation,1), coalesce(w.at_ms,i.started_at_ms,d.created_at_ms),
           i.ordinal,'webhook',
           CASE WHEN a.body IS NULL THEN CASE WHEN d.state='pending' THEN 'queued' ELSE 'cancelled' END
                WHEN a.body='null' THEN 'running'
                WHEN replace(a.body, '\u0000', '\ufffd')::json->>'failure' IS NULL THEN 'succeeded' ELSE 'failed' END,
           coalesce(a.generation,1),a.exit_code,(replace(w.body, '\u0000', '\ufffd')::json->>'latency_ms')::bigint,
           invocation->>'execution_id', invocation#>>'{event,runbook_id}',
           coalesce(invocation#>>'{event,runbook_slug}',invocation#>>'{event,runbook_id}'),
           invocation#>>'{event,step_run_id}', invocation#>>'{event,step_run_id}',
           CASE WHEN $11 IS NOT NULL THEN json_build_object('event',invocation->'event')::text END,
           CASE WHEN $11 IS NOT NULL THEN a.body END
    FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING(delivery_id)
    CROSS JOIN LATERAL (VALUES (replace(i.body, '\u0000', '\ufffd')::json)) j(invocation)
    LEFT JOIN runbook.function_invocation_attempt a ON a.invocation_id=i.invocation_id
        AND a.org_id=$1 AND a.project_id=$2
    LEFT JOIN runbook.webhook_attempt w ON w.delivery_id=i.delivery_id AND w.number=a.generation
    WHERE $5 AND i.org_id=$1 AND i.project_id=$2 AND i.function_id=$3
      AND ($10 IS NULL OR $10=invocation#>>'{event,runbook_id}' OR $10=invocation#>>'{event,runbook_slug}')
      AND ($11 IS NULL OR i.invocation_id=split_part($11,'-',1))
      AND ($9 IS NULL OR i.ordinal::text=$9)
    UNION ALL
    SELECT t.id,t.requested_at_ms,NULL,'draft',
           coalesce(draft#>>'{outcome,status}',
             CASE WHEN t.expires_at_ms<=extract(epoch FROM now())*1000
                    OR (draft#>>'{claim,deadline_ms}')::bigint<=extract(epoch FROM now())*1000 THEN 'expired'
                  WHEN draft->>'claim' IS NOT NULL THEN 'running' ELSE 'queued' END),
           1,(draft#>>'{outcome,exit_code}')::smallint,(draft#>>'{outcome,duration_ms}')::bigint,
           NULL,NULL,NULL,NULL,NULL,
           CASE WHEN $11 IS NOT NULL AND t.expires_at_ms>extract(epoch FROM now())*1000
                THEN (replace(t.payload, '\u0000', '\ufffd')::json->'inputs')::text END,
           CASE WHEN $11 IS NOT NULL THEN (draft->'outcome')::text END
    FROM runbook.function_draft_test t
    CROSS JOIN LATERAL (VALUES (replace(t.result, '\u0000', '\ufffd')::json)) j(draft)
    WHERE t.org_id=$1 AND t.project_id=$2 AND t.actor_id=$6 AND t.function_name=$4
      AND $10 IS NULL AND t.requested_at_ms >= $7 AND t.result IS NOT NULL
      AND ($11 IS NULL OR t.id=$11)
)
SELECT * FROM runs WHERE at_ms >= $7 AND ($8::text IS NULL OR status=$8)
    AND ($9::text IS NULL OR coalesce(version::text,'draft')=$9) AND ($11 IS NULL OR id=$11)
ORDER BY at_ms DESC,id COLLATE "C" DESC LIMIT $12
