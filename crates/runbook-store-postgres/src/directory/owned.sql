-- Bind names through the published pins, even after a user is renamed.
SELECT CASE WHEN r.origin='git' THEN 'git'
            WHEN r.archived OR r.draft_source<>convert_to(v.source,'UTF8') THEN 'draft'
            ELSE 'runbook' END AS kind,
       r.runbook_id AS id,p.slug,r.slug AS label,refs.names,r.draft_revision,NULL::bigint
FROM runbook.runbook r JOIN runbook.project p USING(org_id,project_id)
JOIN LATERAL (SELECT source,pins FROM runbook.runbook_version
    WHERE org_id=r.org_id AND project_id=r.project_id AND runbook_id=r.runbook_id
    AND number IS NOT NULL ORDER BY number DESC LIMIT 1) v ON true
JOIN LATERAL (SELECT array_agg(key ORDER BY key) names FROM jsonb_each_text(replace(v.pins,'\u0000','\ufffd')::jsonb->'users')
    WHERE value=$2) refs ON refs.names IS NOT NULL
WHERE r.org_id=$1
UNION ALL
SELECT 'step',a.execution_id,p.slug,a.step_run_id,'{}',(replace(a.body,'\u0000','\ufffd')::jsonb->>'routing_revision')::bigint,NULL
FROM runbook.assignment a JOIN runbook.execution_owner o USING(execution_id)
JOIN runbook.project p USING(org_id,project_id)
WHERE o.org_id=$1 AND a.recipients && ARRAY['user:'||$2]
UNION ALL
SELECT 'claim',c.execution_id,p.slug,c.step_run_id,'{}',NULL,c.lease_deadline_at_ms
FROM runbook.execution_claim c JOIN runbook.execution_owner o USING(execution_id)
JOIN runbook.project p USING(org_id,project_id)
WHERE o.org_id=$1 AND NOT c.released AND (replace(c.body,'\u0000','\ufffd')::jsonb #>> '{owner,user_id}'=$2
 OR replace(c.body,'\u0000','\ufffd')::jsonb #>> '{owner,principal_id}'='agent:'||$2)
UNION ALL
SELECT 'webhook',w.subscription_id,p.slug,
  CASE WHEN replace(w.body,'\u0000','\ufffd')::jsonb->>'enabled'<>'true' THEN 'Disabled'
    WHEN p.archived OR NOT u.active OR (u.org_role='member' AND m.user_id IS NULL)
      THEN 'Stopped · sponsor lacks source access' ELSE 'Enabled · sponsor has source access' END,'{}',NULL,NULL
FROM runbook.webhook_subscription w JOIN runbook.project p USING(org_id,project_id)
JOIN runbook.org_user u ON u.org_id=w.org_id AND u.user_id=$2
LEFT JOIN runbook.project_member m ON m.project_id=w.project_id AND m.org_id=w.org_id AND m.user_id=$2
WHERE w.org_id=$1 AND w.deleted_at_ms IS NULL AND replace(w.body,'\u0000','\ufffd')::jsonb #>> '{target,sponsor}'=$2
UNION ALL
SELECT 'credentials','personal',NULL,count(*)::text || ' personal or sponsored tokens','{}',NULL,NULL
FROM runbook.credential
WHERE org_id=$1 AND revoked_at IS NULL AND replace(payload,'\u0000','\ufffd')::jsonb #>> '{principal,User,user_id}'=$2
 AND (replace(payload,'\u0000','\ufffd')::jsonb->>'expires_at')::bigint>extract(epoch FROM statement_timestamp())*1000
HAVING count(*)>0
UNION ALL
SELECT 'invitation',invitation_id,NULL,'Pending invitation','{}',NULL,NULL
FROM runbook.invitation WHERE org_id=$1 AND invited_by=$2 AND state='pending'
 AND expires_at>extract(epoch FROM statement_timestamp())*1000
ORDER BY 1,2,4
