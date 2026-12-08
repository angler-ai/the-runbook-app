WITH candidates AS (
    (SELECT i.invocation_id, 0 AS priority, i.lease_until_ms AS due
     FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING (delivery_id)
     WHERE i.org_id=$1 AND i.project_id=$2 AND i.lease_until_ms<=$3
       AND d.state='pending' AND d.target_kind='function'
     ORDER BY i.lease_until_ms LIMIT $4)
    UNION ALL
    (SELECT i.invocation_id, 0, i.deadline_at_ms
     FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING (delivery_id)
     WHERE i.org_id=$1 AND i.project_id=$2 AND i.deadline_at_ms<=$3
       AND d.state='pending' AND d.target_kind='function'
     ORDER BY i.deadline_at_ms LIMIT $4)
    UNION ALL
    (SELECT i.invocation_id, 0, i.deadline_at_ms
     FROM runbook.webhook_delivery d JOIN runbook.function_invocation i USING (delivery_id)
     JOIN runbook.webhook_subscription s ON s.subscription_id=i.subscription_id
     WHERE d.org_id=$1 AND d.project_id=$2 AND d.state='pending' AND d.target_kind='function'
       AND (s.body::jsonb->>'enabled'='false'
            OR s.body::jsonb #>> '{target,authorization_generation}'<>i.authorization_generation::text)
     ORDER BY i.deadline_at_ms LIMIT $4)
    UNION ALL
    (SELECT i.invocation_id, 1, d.next_attempt_at_ms
     FROM runbook.webhook_delivery d JOIN runbook.function_invocation i USING (delivery_id)
     WHERE $5 AND d.org_id=$1 AND d.project_id=$2 AND d.state='pending'
       AND d.target_kind='function' AND d.next_attempt_at_ms<=$3 AND i.claim_id IS NULL
     ORDER BY d.next_attempt_at_ms LIMIT $4)
)
SELECT invocation_id FROM (
    SELECT DISTINCT ON (invocation_id) invocation_id, priority, due
    FROM candidates ORDER BY invocation_id, priority, due
) unique_candidates
ORDER BY priority, due, invocation_id LIMIT $4
