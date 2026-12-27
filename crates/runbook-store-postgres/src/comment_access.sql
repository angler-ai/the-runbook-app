-- Mirror project_access(Read/Manage) for the composer. Runners have no
-- person, so the recipient subquery never runs for them.
SELECT coalesce(d.revision,0), t.expires_at_ms <= extract(epoch FROM now())*1000,
       coalesce(u.active AND (u.org_role IN ('admin','owner') OR m.role='admin'),false),
       CASE WHEN u.active AND NOT p.archived AND
            (u.org_role IN ('admin','owner') OR m.role IN ('viewer','operator','editor','admin')) THEN
         (SELECT json_agg(json_build_object('id',a.user_id,'name',a.name) ORDER BY a.user_id)::text
          FROM runbook.org_user a
          LEFT JOIN runbook.project_member b ON b.org_id=a.org_id AND b.user_id=a.user_id AND b.project_id=$3
          WHERE a.org_id=$2 AND a.active AND (a.org_role IN ('admin','owner') OR b.role IN ('viewer','operator','editor','admin')))
       END
FROM runbook.execution e
JOIN runbook.execution_owner o USING(execution_id)
LEFT JOIN runbook.discussion d USING(execution_id)
LEFT JOIN runbook.draft_test t USING(execution_id)
LEFT JOIN runbook.project p ON p.org_id=$2 AND p.project_id=$3
LEFT JOIN runbook.org_user u ON u.org_id=p.org_id AND u.user_id=$5
LEFT JOIN runbook.project_member m ON m.org_id=u.org_id AND m.user_id=u.user_id AND m.project_id=$3
WHERE e.execution_id=$1 AND o.org_id=$2 AND o.project_id=$3
  AND ($4::text IS NULL OR EXISTS (SELECT FROM runbook.step_run_index s
       WHERE s.execution_id=$1 AND s.org_id=$2 AND s.project_id=$3 AND s.step_run_id=$4))
