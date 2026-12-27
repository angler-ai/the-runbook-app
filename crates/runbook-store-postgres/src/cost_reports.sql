WITH clock AS (SELECT coalesce(to_timestamp($1::bigint/1000.0),now()) AS instant),
due AS (
 SELECT s.org_id FROM runbook.cost_report_settings s,clock
 WHERE channel<>'' AND (alert OR cadence<>'off') AND due_at<=instant
 ORDER BY due_at,org_id LIMIT 1 FOR UPDATE OF s SKIP LOCKED
), picked AS (
 UPDATE runbook.cost_report_settings s SET due_at=instant+interval '5 minutes'
 FROM due,clock WHERE s.org_id=due.org_id
 RETURNING s.*,instant AT TIME ZONE zone AS local_time
), bounds AS (
 SELECT *,CASE cadence WHEN 'weekly' THEN 7 ELSE 1 END AS days,local_time::date AS today,
 extract(epoch FROM (local_time::date::timestamp AT TIME ZONE zone))*1000 AS midnight,
 extract(epoch FROM ((local_time::date-14)::timestamp AT TIME ZONE zone))*1000 AS baseline,
 extract(epoch FROM ((local_time::date+1)::timestamp AT TIME ZONE zone))*1000 AS tomorrow,
 extract(epoch FROM ((local_time::date-CASE cadence WHEN 'weekly' THEN 7 ELSE 1 END)::timestamp AT TIME ZONE zone))*1000 AS period_start,
 extract(epoch FROM ((local_time::date-CASE cadence WHEN 'weekly' THEN 14 ELSE 2 END)::timestamp AT TIME ZONE zone))*1000 AS previous_start
 FROM picked
), totals AS (
 SELECT b.*,a.* FROM bounds b CROSS JOIN LATERAL (
 SELECT coalesce(sum(cost) FILTER(WHERE at_ms>=midnight),0) AS spent,
 coalesce(sum(cost) FILTER(WHERE at_ms<midnight),0) AS prior,
 coalesce(sum(cost) FILTER(WHERE at_ms>=period_start AND at_ms<midnight),0) AS report,
 coalesce(sum(cost) FILTER(WHERE at_ms>=previous_start AND at_ms<period_start),0) AS previous
 FROM (SELECT at_ms,model_micro_usd::numeric+compute_micro_usd AS cost FROM runbook.analytics_cost
 WHERE org_id=b.org_id AND at_ms>=baseline::bigint AND at_ms<tomorrow::bigint) charges
 ) a
), messages AS (
 SELECT org_id,channel,today,'report' AS kind,cadence AS label,today-1 AS ending,report AS amount,today-days AS starting,previous,zone,multiplier FROM totals
 WHERE local_time::time>='09:00' AND (cadence='daily' OR (cadence='weekly' AND extract(isodow FROM today)=1))
 UNION ALL SELECT org_id,channel,today,'alert','alert',today,spent,today,prior/14,zone,multiplier FROM totals
 WHERE alert AND spent>=minimum_usd::numeric*1000000 AND spent*14>prior*multiplier::numeric
), claimed AS (
 INSERT INTO runbook.cost_report_delivery AS d(org_id,local_day,kind) SELECT org_id,today,kind FROM messages
 ON CONFLICT(org_id,local_day,kind) DO UPDATE SET retry_at=NULL,attempts=d.attempts+1
 WHERE d.retry_at<=(SELECT instant FROM clock) RETURNING *
)
SELECT channel,label,ending::text,(amount/1000000)::float8,starting::text,(previous/1000000)::float8,
 m.org_id,today::text,m.kind,zone,multiplier,c.attempts FROM messages m
JOIN claimed c ON c.org_id=m.org_id AND c.local_day=m.today AND c.kind=m.kind
