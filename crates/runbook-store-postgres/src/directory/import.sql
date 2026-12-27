WITH incoming AS (
 SELECT * FROM jsonb_to_recordset($3::text::jsonb) AS t(id text,at_ms bigint,action text,person text,actor text,kind text)
 WHERE length(id) BETWEEN 1 AND 128 AND at_ms BETWEEN (extract(epoch FROM now()-interval '400 days')*1000)::bigint
 AND (extract(epoch FROM now()+interval '1 day')*1000)::bigint
), mapped AS (
 SELECT t.*,l.org_id,l.user_id,coalesce(a.user_id,u.user_id) AS actor_id FROM incoming t
 JOIN runbook.auth_link l ON l.auth_user_id=t.person
 LEFT JOIN runbook.auth_link a ON a.auth_user_id=t.actor AND a.org_id=l.org_id
 LEFT JOIN runbook.org_user u ON u.user_id=t.actor AND u.org_id=l.org_id
 WHERE $2::text IS NULL
 UNION ALL
 SELECT t.*,i.org_id,NULL,u.user_id FROM incoming t JOIN runbook.runner_installs i ON i.id=$2
 LEFT JOIN runbook.org_user u ON u.org_id=i.org_id AND u.user_id=t.actor WHERE $2 IS NOT NULL
)
INSERT INTO runbook.org_audit(org_id,occurred_at,actor_kind,actor_id,action,target_kind,target_id,source,source_key)
SELECT org_id,to_timestamp(at_ms/1000.0),
 CASE WHEN kind IN ('agent','service') THEN kind WHEN actor_id IS NULL THEN 'system' ELSE 'person' END,actor_id,
 CASE WHEN $2 IS NULL AND action IN ('session.started','session.ended','sign_in.failed','mfa.totp_setup_started',
 'mfa.totp_enrolled','mfa.reset','mfa.passkey_enrolled','mfa.passkey_removed','mfa.totp_removed','mfa.backup_code_used',
 'mfa.backup_codes_regenerated','mfa.locked','mfa.verified','mfa.failed') THEN action
 WHEN $2 IS NOT NULL AND length(action)<=80 AND action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' THEN CASE WHEN action LIKE 'runner.%' THEN action ELSE 'runner.'||action END
 ELSE CASE WHEN $2 IS NULL THEN 'auth.other' ELSE 'runner.other' END END,
 CASE WHEN $2 IS NULL THEN 'person' ELSE 'installation' END,coalesce(user_id,$2),$1,
 encode(sha256(convert_to(id,'UTF8')),'hex') FROM mapped
ON CONFLICT(org_id,source,source_key) DO NOTHING
