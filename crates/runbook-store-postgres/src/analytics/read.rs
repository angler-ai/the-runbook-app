//! Aggregate runs and charges separately: their clocks and cardinalities differ.
//! SQL fragments come only from the closed dimension and sort lists. Every
//! filter value, date, zone and organization is a bind parameter.
use crate::{
    DatabaseConfig,
    pool::Pool,
    rows::{connection, db, decode},
};
use futures_util::{TryStreamExt, pin_mut};
use runbook_core::{StoreError, listing::DraftListing};
use runbook_model::{OrganizationId, analytics_api::*};
use serde_json::{Value, json};
use tokio_postgres::types::ToSql;

const BOUNDS: &str = "WITH dates AS (
    SELECT $2::text::date AS start_day,$3::text::date+1 AS end_day
), bounds AS MATERIALIZED (
    SELECT (extract(epoch FROM (start_day::timestamp AT TIME ZONE $4))*1000)::bigint AS lo,
           (extract(epoch FROM (end_day::timestamp AT TIME ZONE $4))*1000)::bigint AS hi,
           (extract(epoch FROM ((start_day-(end_day-start_day))::timestamp AT TIME ZONE $4))*1000)::bigint AS prev
    FROM dates
)";

fn statement(q: &AnalyticsQuery) -> String {
    let dim =
        q.by.as_ref()
            .or(q.split.as_ref())
            .map(String::as_str)
            .unwrap_or("");
    let summary = q.bucket.is_none() && q.by.is_none();
    let series = q.bucket.is_some();
    let split = q.split.is_some();
    let step = dim == "step";
    let cost_dim = matches!(dim, "runner_group" | "agent" | "model");
    let cost_filter = q.filters[2..5].iter().any(|f| !f.is_empty());
    let attr =
        matches!(dim, "start_kind" | "status") || q.filters[5..].iter().any(|f| !f.is_empty());
    let lower = if summary { "prev" } else { "lo" };
    let unit = if q.bucket.as_deref() == Some("month") {
        "month"
    } else {
        "day"
    };
    let bucket = |clock: &str| {
        if series {
            format!(
                "date_trunc('{unit}',to_timestamp({clock}/1000.0::float8) AT TIME ZONE $4)::date"
            )
        } else if summary {
            format!("CASE WHEN {clock}>=lo THEN 1 ELSE 0 END")
        } else {
            "1::int".into()
        }
    };
    let period = |clock: &str| {
        if summary {
            format!("({clock}>=lo)")
        } else {
            "true".into()
        }
    };
    let (rkey, ckey) = match dim {
        "project" => ("r.project_id", "c.project_id"),
        "runbook" => ("r.runbook_id", "coalesce(c.runbook_id,'untied')"),
        "status" => ("r.status", "coalesce(a.status,'untied')"),
        "start_kind" => ("r.start_kind", "coalesce(a.start_kind,'untied')"),
        "step" => (
            "r.runbook_id||'/'||s.step_id",
            "coalesce(c.runbook_id||'/'||c.step_id,'untied')",
        ),
        "runner_group" => (
            "coalesce(m.k,'none')",
            "coalesce(c.runner_group_id,'unknown')",
        ),
        "agent" => ("coalesce(m.k,'unknown')", "coalesce(c.agent_id,'unknown')"),
        "model" => ("coalesce(m.k,'unknown')", "coalesce(c.model,'unknown')"),
        _ => ("''::text", "''::text"),
    };
    let ckey = if matches!(
        dim,
        "runbook" | "step" | "start_kind" | "status" | "agent" | "model" | "runner_group"
    ) {
        format!("CASE WHEN c.source='test' THEN 'test_runs' ELSE {ckey} END")
    } else {
        ckey.to_owned()
    };
    let join = if attr {
        "LEFT JOIN runbook.analytics_run a ON a.execution_id=c.execution_id AND a.org_id=c.org_id"
    } else {
        ""
    };
    let constraints = if attr {
        "AND ($10::text[]='{}' OR a.status=ANY($10)) AND ($11::text[]='{}' OR a.start_kind=ANY($11))"
    } else {
        ""
    };
    let tokens = if series {
        ""
    } else {
        ",c.input_tokens,c.output_tokens,c.cached_tokens"
    };
    let mut sql = format!("{BOUNDS},
    charges AS NOT MATERIALIZED (
      SELECT c.execution_id,c.project_id,{ckey} k,{} d,{} period,
             c.model_micro_usd model,CASE WHEN c.source='assistant' THEN c.model_micro_usd ELSE 0 END assistant,CASE WHEN c.source='summary' THEN c.model_micro_usd ELSE 0 END summaries,c.compute_micro_usd compute{tokens}
      FROM runbook.analytics_cost c {join} CROSS JOIN bounds
      WHERE c.org_id=$1 AND c.at_ms>={lower} AND c.at_ms<hi
        AND ($5::text[]='{{}}' OR c.project_id=ANY($5))
        AND ($6::text[]='{{}}' OR c.runbook_id=ANY($6))
        AND ($7::text[]='{{}}' OR c.runner_group_id=ANY($7))
        AND ($8::text[]='{{}}' OR c.agent_id=ANY($8))
        AND ($9::text[]='{{}}' OR c.model=ANY($9)) {constraints}
    ), eligible AS (
      SELECT r.execution_id,r.project_id,r.runbook_id,r.status,r.start_kind,r.duration_ms,{} d,{} period
      FROM runbook.analytics_run r CROSS JOIN bounds
      WHERE r.org_id=$1 AND r.created_at_ms>={lower} AND r.created_at_ms<hi
        AND ($5='{{}}' OR r.project_id=ANY($5)) AND ($6='{{}}' OR r.runbook_id=ANY($6))
        AND ($10::text[]='{{}}' OR r.status=ANY($10)) AND ($11::text[]='{{}}' OR r.start_kind=ANY($11))
    )",bucket("c.at_ms"),period("c.at_ms"),bucket("r.created_at_ms"),period("r.created_at_ms"));
    const FOLD: &str = "CASE WHEN k IN (SELECT k FROM top_keys) THEN k ELSE 'other' END";
    let costkey = if split { FOLD } else { "k" };
    let mut joins = String::new();
    let cost_breakdown = cost_dim && !series;
    let mut paying = "";
    let mut member_fields = "";
    if cost_breakdown {
        // Membership also counts payers whose runs started outside the window.
        // Keep the read of money and tokens out of this wide join.
        let how = if cost_filter { "RIGHT" } else { "FULL" };
        joins = format!(
            "{how} JOIN (SELECT execution_id,k,bool_or(model>0 OR compute>0) paid FROM charges
              WHERE execution_id IS NOT NULL GROUP BY execution_id,k) m USING(execution_id)"
        );
        member_fields = ",m.paid";
        paying = ",count(*) FILTER (WHERE paid) paying";
    } else if cost_dim {
        if split {
            let missing = if dim == "runner_group" {
                "none"
            } else {
                "unknown"
            };
            sql.push_str(&format!(
                ", top_keys AS (
              SELECT k FROM (SELECT k,sum(model+compute) dollars FROM charges GROUP BY k
                UNION ALL SELECT '{missing}',0) ranked GROUP BY k ORDER BY sum(dollars) DESC,k LIMIT 8
            )",
            ));
        }
        let how = if cost_filter { "JOIN" } else { "LEFT JOIN" };
        joins = format!(
            "{how} (SELECT DISTINCT execution_id,{costkey} k FROM charges WHERE execution_id IS NOT NULL) m USING(execution_id)"
        );
    } else if cost_filter {
        joins =
            "JOIN (SELECT DISTINCT execution_id,period FROM charges) m USING(execution_id,period)"
                .into();
    }
    if step {
        joins.push_str(" JOIN LATERAL (SELECT DISTINCT step_id FROM runbook.analytics_step WHERE org_id=$1 AND execution_id=r.execution_id) s ON true");
    }
    sql.push_str(&format!(
        ", members AS (SELECT r.*,{rkey} k{member_fields} FROM eligible r {joins})"
    ));
    // Fold before deduplicating membership: each run contributes at
    // most once to Other even when it used several small model profiles.
    if split && !cost_dim {
        sql.push_str(
            ", top_keys AS (
          SELECT k FROM (SELECT k,sum(model+compute) dollars FROM charges GROUP BY k
                         UNION ALL SELECT DISTINCT k,0 FROM members) u
          GROUP BY k ORDER BY sum(dollars) DESC,k LIMIT 8
        )",
        );
    }
    let runkey = if split { FOLD } else { "k" };
    if q.drill.is_some() {
        let day = if series {
            "to_char(d,'YYYY-MM-DD')=$13"
        } else if summary {
            "d=1 AND $13::text IS NULL"
        } else {
            "$13::text IS NULL"
        };
        return format!("{sql}, selected AS (
          SELECT DISTINCT execution_id,project_id,status,runbook_id FROM members
          WHERE status IS NOT NULL AND ({day}) AND ($12::text IS NULL OR {runkey}=$12)
        ), matched AS (
          SELECT s.*,o.execution_id IS NULL AS deleted FROM selected s
          LEFT JOIN runbook.execution_owner o ON o.execution_id=s.execution_id COLLATE \"default\" AND o.org_id=$1 AND o.project_id=s.project_id
        ), totals AS (
          SELECT count(*) AS total,count(*) FILTER(WHERE deleted) AS removed,
            (SELECT coalesce(sum(model::numeric+compute),0)::float8/1000000 FROM charges
             WHERE execution_id IS NULL AND ({day}) AND ($12 IS NULL OR {costkey}=$12)) AS untied
          FROM matched
        ), page AS (
          SELECT * FROM matched WHERE ($14::text IS NULL OR execution_id<$14)
          ORDER BY execution_id DESC LIMIT 51)
          SELECT p.execution_id,p.status,p.deleted,r.title,a.started_at_ms,p.runbook_id,
          b.slug,CASE WHEN row_number() OVER(PARTITION BY p.runbook_id ORDER BY p.execution_id DESC)=1 THEN b.draft_source END,
          t.total,t.removed,t.untied,
          (SELECT count(*) FROM runbook.slack_feedback f WHERE f.org_id=$1 AND f.execution_id=p.execution_id COLLATE \"default\" AND f.positive AND NOT p.deleted),
          (SELECT count(*) FROM runbook.slack_feedback f WHERE f.org_id=$1 AND f.execution_id=p.execution_id COLLATE \"default\" AND NOT f.positive AND NOT p.deleted)
          FROM totals t LEFT JOIN page p ON true
          LEFT JOIN runbook.run_summary r ON NOT p.deleted AND r.execution_id=p.execution_id COLLATE \"default\"
          LEFT JOIN runbook.analytics_run a ON a.org_id=$1 AND a.execution_id=p.execution_id AND a.project_id=p.project_id
          LEFT JOIN runbook.runbook b ON b.org_id=$1 AND b.project_id=p.project_id AND b.runbook_id=p.runbook_id
          ORDER BY p.execution_id DESC");
    }
    let percentiles = if series {
        ""
    } else {
        ",percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) p50,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) p95"
    };
    // Group by execution before counting payers. Null execution IDs
    // contribute to spend, never to the denominator. Series need no count.
    let grouped_day = if series || summary { "d" } else { "1::int" };
    let cost_source = if series || cost_breakdown {
        "charges"
    } else {
        "(SELECT d,k,execution_id,min(project_id) project_id,sum(model) model,sum(assistant) assistant,sum(summaries) summaries,sum(compute) compute,
                 sum(input_tokens) input_tokens,sum(output_tokens) output_tokens,sum(cached_tokens) cached_tokens
          FROM charges GROUP BY k,d,execution_id) per_execution"
    };
    let extra = if cost_breakdown {
        ",sum(input_tokens) inputs,sum(output_tokens) outputs,sum(cached_tokens) cached,
        sum(model+compute) FILTER (WHERE execution_id IS NULL) untied"
    } else if series {
        ""
    } else {
        ",sum(input_tokens) inputs,sum(output_tokens) outputs,sum(cached_tokens) cached,
        sum(model+compute) FILTER (WHERE execution_id IS NULL) untied,
        count(execution_id) FILTER (WHERE model+compute>0) paying"
    };

    sql.push_str(&format!(
        ",
    grouped_runs AS (
      SELECT {grouped_day} d,{runkey} k,min(project_id) project_id,count(status) runs,
         count(*) FILTER (WHERE status='succeeded') succeeded,
         count(*) FILTER (WHERE status='failed') failed,
         count(*) FILTER (WHERE status='cancelled') cancelled {percentiles} {paying}
      FROM members GROUP BY 1,2
    ), grouped_costs AS (
      SELECT {grouped_day} d,{costkey} k,min(project_id) project_id,sum(model) model,sum(assistant) assistant,sum(summaries) summaries,sum(compute) compute {extra}
      FROM {cost_source} GROUP BY 2,1
    )"
    ));
    let step_join = if summary || step {
        let key = if step {
            "r.runbook_id||'/'||s.step_id"
        } else {
            "''::text"
        };
        let where_clause = if step {
            "WHERE s.org_id=$1"
        } else {
            "WHERE s.org_id=$1 AND s.approval_wait_ms IS NOT NULL"
        };
        // Aggregate individual materializations separately from distinct run counts.
        let source = if step { "eligible" } else { "members" };
        let matching = if step && cost_filter {
            "JOIN (SELECT DISTINCT execution_id FROM charges) m USING(execution_id)"
        } else {
            ""
        };
        sql.push_str(&format!(", steps AS (
          SELECT r.d,{key} k,count(*) step_runs,sum(s.attempts) attempts,
          count(*) FILTER (WHERE s.status IN ('failed','timed_out','expired')) step_failures,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY s.approval_wait_ms) approval_wait_p50_ms
          FROM {source} r JOIN runbook.analytics_step s USING(execution_id) {matching} {where_clause} GROUP BY 1,2
        )"));
        "LEFT JOIN steps USING(d,k)"
    } else {
        ""
    };
    let fill = if summary {
        "FULL JOIN (VALUES(0,''::text),(1,''::text)) empty(d,k) USING(d,k)".into()
    } else if series && !split {
        format!(
            "FULL JOIN (SELECT g::date d,''::text k FROM dates,generate_series(date_trunc('{unit}',start_day::timestamp),end_day::timestamp-interval '1 day',interval '1 {unit}') g) empty USING(d,k)"
        )
    } else {
        String::new()
    };
    let project = if matches!(dim, "step" | "runbook" | "project") {
        "coalesce(r.project_id,c.project_id)"
    } else {
        "NULL::text"
    };
    let mut fields = String::new();
    if !series {
        fields.push_str(
            ",p50 duration_p50_ms,p95 duration_p95_ms,
         succeeded::float8/nullif(succeeded+failed,0) success_rate,
         (model+compute-untied)/1000000.0/nullif(paying,0) cost_per_run_usd,
         inputs input_tokens,outputs output_tokens,cached cached_tokens",
        );
        if summary {
            fields.push_str(",succeeded+failed+cancelled finished,untied/1000000.0 untied_usd,approval_wait_p50_ms,
             (to_timestamp(least((SELECT min(created_at_ms) FROM runbook.analytics_run WHERE org_id=$1),
                                 (SELECT min(at_ms) FROM runbook.analytics_cost WHERE org_id=$1))/1000.0::float8)
               AT TIME ZONE $4)::date data_since");
        } else {
            fields.push_str(
                ",coalesce((model+compute)/nullif(sum(model+compute) OVER (),0),0) share",
            );
            if step {
                fields.push_str(",step_runs,step_failures,attempts,approval_wait_p50_ms")
            }
        }
    }
    let stats = if series {
        ""
    } else {
        ",p50,p95,paying,coalesce(untied,0) untied,coalesce(inputs,0) inputs,
        coalesce(outputs,0) outputs,coalesce(cached,0) cached"
    };
    let steps = if step || summary {
        ",step_runs,step_failures,attempts,approval_wait_p50_ms"
    } else {
        ""
    };
    let sort = SORTS
        .iter()
        .find(|s| **s == q.sort)
        .copied()
        .unwrap_or("total_usd");
    let order = if q.asc { "ASC" } else { "DESC" };
    let ordering = if q.by.is_some() {
        format!("{sort} {order} NULLS LAST,key")
    } else {
        "date,key".into()
    };
    let nullable = if q.by.is_some() && !step {
        ",null::bigint step_runs,null::bigint step_failures,null::bigint attempts,null::float8 approval_wait_p50_ms"
    } else {
        ""
    };
    let label = match dim {
        "project" => "p.title",
        "runner_group" => "(SELECT name FROM runbook.runner_groups WHERE org_id=$1 AND id=t.key)",
        "agent" => {
            "(SELECT name FROM runbook.runner_agents WHERE org_id=$1 AND agent_id=t.key ORDER BY install_id LIMIT 1)"
        }
        _ => "NULL::text",
    };
    // A series or step page may repeat a large draft hundreds of times.
    // Fetch it on the first row in display order and cache the title by ID.
    let (rb_join, draft) = if matches!(dim, "runbook" | "step") {
        let id = if step {
            "split_part(t.key,'/',1)"
        } else {
            "t.key"
        };
        let join = format!(
            "LEFT JOIN runbook.runbook b ON b.org_id=$1 AND b.runbook_id={id} AND b.project_id=t.project_id"
        );
        let draft = if step || series {
            format!(
                "b.slug,CASE WHEN row_number() OVER(PARTITION BY {id} ORDER BY {ordering})=1 THEN b.draft_source END"
            )
        } else {
            "b.slug,b.draft_source".into()
        };
        (join, draft)
    } else {
        (String::new(), "NULL::text,NULL::bytea".into())
    };
    sql.push_str(&format!(",
    combined AS (
      SELECT d,k,{project} project_id,coalesce(runs,0) runs,coalesce(succeeded,0) succeeded,
         coalesce(failed,0) failed,coalesce(cancelled,0) cancelled,coalesce(model,0) model,coalesce(assistant,0) assistant,coalesce(summaries,0) summaries,coalesce(compute,0) compute {stats} {steps}
      FROM grouped_runs r FULL JOIN grouped_costs c USING(d,k) {fill} {step_join}
    ), totals AS (
      SELECT d AS date,k AS key,project_id,runs,succeeded,failed,cancelled,
         (model-assistant-summaries)/1000000.0 model_usd,assistant/1000000.0 assistant_usd,summaries/1000000.0 summaries_usd,compute/1000000.0 compute_usd,(model+compute)/1000000.0 total_usd
         {fields}{nullable}
      FROM combined
    ), page AS (SELECT * FROM totals ORDER BY {ordering} LIMIT $12)
    SELECT row_to_json(t)::text,p.title,{label},{draft}
    FROM page t LEFT JOIN runbook.project p ON p.org_id=$1 AND p.project_id=t.project_id {rb_join}
    ORDER BY {ordering}"));
    sql
}

fn label(row: &tokio_postgres::Row, key: &str, dim: &str) -> String {
    if key.is_empty() && dim == "project" {
        return "No project".into();
    }
    if key == "test_runs" {
        return "Test runs".into();
    }
    if let Some(name) = row.get::<_, Option<String>>(2) {
        return name;
    }
    if let (Some(slug), Some(bytes)) = (
        row.get::<_, Option<&str>>(3),
        row.get::<_, Option<&[u8]>>(4),
    ) {
        return DraftListing::of(slug, std::str::from_utf8(bytes).ok()).title;
    }
    match key {
        "untied" => "Not tied to a run".into(),
        "other" => "Other".into(),
        "none" if dim == "runner_group" => "No runner".into(),
        "unknown" if dim == "runner_group" => "Unknown runner".into(),
        "unknown" => "Unknown".into(),
        _ => key.into(),
    }
}
fn typed<T: serde::de::DeserializeOwned + serde::Serialize>(
    value: Value,
) -> Result<Value, StoreError> {
    serde_json::from_value::<T>(value)
        .and_then(serde_json::to_value)
        .map_err(|_| StoreError::Backend("analytics.invalid_response"))
}
fn query_error(error: tokio_postgres::Error) -> StoreError {
    use tokio_postgres::error::SqlState;
    match error.code() {
        Some(&SqlState::QUERY_CANCELED) => StoreError::Backend("analytics.query_timeout"),
        // The database and chrono-tz can have different IANA releases.
        Some(&SqlState::INVALID_PARAMETER_VALUE) => {
            StoreError::InvalidBatch("analytics.invalid_zone")
        }
        _ => db(error),
    }
}

pub async fn query(
    config: &DatabaseConfig,
    org: &OrganizationId,
    q: AnalyticsQuery,
) -> Result<Value, StoreError> {
    let mut conn = Pool::new(config.clone()).get().await.map_err(connection)?;
    // SET LOCAL ends on commit or rollback. Conn discards the connection
    // on cancellation while a transaction is still open.
    conn.begin("BEGIN READ ONLY; SET LOCAL statement_timeout = '10s'")
        .await
        .map_err(db)?;
    let result = read_report(conn.client(), org, q).await;
    if result.is_ok() {
        conn.commit().await.map_err(db)?;
    } else {
        conn.rollback().await;
    }
    result
}

async fn read_report(
    client: &tokio_postgres::Client,
    org: &OrganizationId,
    q: AnalyticsQuery,
) -> Result<Value, StoreError> {
    let limit = q.by.as_ref().map(|_| q.limit.min(1000) as i64 + 1);
    let org = org.as_str();
    let mut params: Vec<&(dyn ToSql + Sync)> = vec![&org, &q.from, &q.to, &q.tz];
    for f in &q.filters {
        params.push(f)
    }
    if let Some(drill) = &q.drill {
        params.extend([
            &drill.key as &(dyn ToSql + Sync),
            &drill.date,
            &drill.before,
        ]);
        let rows = client
            .query(&statement(&q), &params)
            .await
            .map_err(query_error)?;
        let mut labels = std::collections::HashMap::new();
        let mut items = Vec::new();
        for r in rows.iter().take(50) {
            let Some(id) = r.get::<_, Option<String>>(0) else {
                continue;
            };
            let rb: &str = r.get(5);
            let runbook_title = labels
                .entry(rb.to_owned())
                .or_insert_with(|| {
                    let slug = r.get::<_, Option<&str>>(6).unwrap_or(rb);
                    DraftListing::of(
                        slug,
                        r.get::<_, Option<&[u8]>>(7)
                            .and_then(|bytes| std::str::from_utf8(bytes).ok()),
                    )
                    .title
                })
                .clone();
            items.push(AnalyticsRunEntry {
                slack_feedback: runbook_model::SlackFeedback::counts(r.get(11), r.get(12)),
                id,
                status: r.get(1),
                deleted: r.get(2),
                title: r.get::<_, Option<String>>(3).unwrap_or_default(),
                started_at_ms: r.get(4),
                runbook_title,
            });
        }
        let next_cursor = (rows.len() > 50).then(|| items[49].id.clone());
        return Ok(json!(AnalyticsRuns {
            items,
            next_cursor,
            total: rows[0].get(8),
            deleted: rows[0].get(9),
            untied_usd: rows[0].get(10)
        }));
    }
    params.push(&limit);
    let rows = client
        .query_raw(&statement(&q), params)
        .await
        .map_err(query_error)?;
    pin_mut!(rows);
    let mut labels = std::collections::HashMap::new();
    let mut values = vec![];
    let dim = q.by.as_ref().or(q.split.as_ref());
    while let Some(row) = rows.try_next().await.map_err(query_error)? {
        let mut item: Value = decode(row.get(0))?;
        if let Some(dim) = dim {
            let key = item["key"].as_str().unwrap_or_default();
            let (id, step_id) = if dim == "step" {
                key.split_once('/')
                    .map_or((key, None), |(rb, step)| (rb, Some(step)))
            } else {
                (key, None)
            };
            let name = labels
                .entry(id.to_owned())
                .or_insert_with(|| label(&row, id, dim));
            if matches!(q.by.as_deref(), Some("step" | "runbook"))
                && !matches!(id, "untied" | "test_runs")
            {
                let runbook_id = json!(id);
                let display = json!(step_id.unwrap_or(name));
                item["runbook_id"] = runbook_id;
                item["runbook_label"] = json!(name);
                item["label"] = display;
            } else {
                item["label"] = json!(name);
            }
            item["project_label"] = json!(
                row.get::<_, Option<&str>>(1)
                    .or(item["project_id"].as_str())
            );
        } else {
            item["key"] = Value::Null;
        }
        values.push(item);
    }
    if let Some(by) = q.by {
        let truncated = values.len() > q.limit;
        values.truncate(q.limit);
        typed::<AnalyticsBreakdown>(json!({"by":by,"truncated":truncated,"items":values}))
    } else if let Some(bucket) = q.bucket {
        typed::<AnalyticsSeries>(json!({"bucket":bucket,"split":q.split,"points":values}))
    } else {
        let [previous, current] = values.as_slice() else {
            return Err(StoreError::Backend("analytics.periods"));
        };
        typed::<AnalyticsSummary>(
            json!({"from":q.from,"to":q.to,"tz":q.tz,"current":current,"previous":previous,"data_since":current["data_since"]}),
        )
    }
}
