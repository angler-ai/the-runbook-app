use super::*;

// Execution search authorizes the tenant first, then excludes draft tests.
// The projection pins ownership at write time so expired runs remain readable
// without a live owner. Apply every filter before grouping or selecting latest.
const VISIBLE: &str = r#"SELECT * FROM runbook.run_metric m
 WHERE role='value' AND org_id=$1 AND project_id=$2 AND runbook_id=$3
 AND at_ms >= CASE WHEN $9::text='run' THEN $4::text::bigint ELSE (extract(epoch FROM ($4::text::date::timestamp AT TIME ZONE $6))*1000)::bigint END
 AND at_ms < CASE WHEN $9='run' THEN $5::text::bigint ELSE (extract(epoch FROM (($5::text::date+1)::timestamp AT TIME ZONE $6))*1000)::bigint END
 AND (cardinality($7::text[])=0 OR status=ANY($7))
 AND (cardinality($8::bigint[])=0 OR version=ANY($8))
 AND (SELECT true FROM runbook.draft_test t WHERE t.execution_id=m.execution_id COLLATE "default") IS NULL"#;

const SUMMARY: &str = r#"
, counts AS (
 SELECT series,date_trunc($9,to_timestamp(at_ms/1000.0::float8) AT TIME ZONE $6)::date AS day,
 CASE WHEN kind='enum' THEN value#>>'{}' END AS opt,count(*) AS n,
 avg(amount) AS mean,min(amount) AS low,max(amount) AS high,
 count(*) FILTER (WHERE value='true'::jsonb) AS yes
 FROM (SELECT series,kind,at_ms,value,CASE WHEN kind IN ('integer','duration','number') THEN value::float8 END AS amount FROM visible) v
 GROUP BY 1,2,3
), points AS (
 SELECT series,day,sum(n) AS n,max(mean) AS mean,min(low) AS low,max(high) AS high,sum(yes) AS yes,
 jsonb_object_agg(opt,n) FILTER(WHERE opt IS NOT NULL) AS opts
 FROM counts GROUP BY series,day
), defs AS (
 SELECT * FROM runbook.run_metric WHERE role='definition' AND org_id=$1 AND project_id=$2 AND runbook_id=$3
), keys AS (
 SELECT series FROM points UNION SELECT series FROM defs WHERE version=$10
)
SELECT k.series,coalesce(d.step_id,l.step_id),coalesce(d.output,l.output),d.title,coalesce(d.unit,l.unit),
 coalesce(d.kind,l.kind),d.options,l.value::text,l.at_ms,l.execution_id,
 p.day::text,p.n::bigint,p.mean,p.low,p.high,p.yes::bigint,p.opts::text
 FROM keys k LEFT JOIN defs d USING(series)
 LEFT JOIN LATERAL (SELECT * FROM visible WHERE series=k.series ORDER BY at_ms DESC,execution_id DESC,step_run_id DESC LIMIT 1) l ON true
 LEFT JOIN points p ON p.series=k.series
 ORDER BY k.series,p.day LIMIT 50001"#;
// Limit after filtering and before the outer sort. A busy series cannot
// displace quieter metrics. Break timestamp ties just like the values page.
const RUNS: &str = r#"
, ranked AS (
 SELECT *,row_number() OVER (PARTITION BY series ORDER BY at_ms DESC,execution_id DESC,step_run_id DESC) AS pos,
 count(*) OVER (PARTITION BY series) AS total FROM visible
), defs AS (
 SELECT * FROM runbook.run_metric WHERE role='definition' AND org_id=$1 AND project_id=$2 AND runbook_id=$3
)
SELECT coalesce(d.series,p.series),coalesce(d.step_id,p.step_id),coalesce(d.output,p.output),d.title,coalesce(d.unit,p.unit),
 coalesce(d.kind,p.kind),d.options,p.value::text,p.at_ms,p.execution_id,
 (to_timestamp(p.at_ms/1000.0::float8) AT TIME ZONE $6)::date::text,p.total,p.version,p.step_run_id
 FROM defs d FULL JOIN (SELECT * FROM ranked WHERE pos<=500) p USING(series)
 WHERE p.series IS NOT NULL OR d.version=$10
 ORDER BY 1,p.pos DESC LIMIT 50001"#;
const PAGE: &str = r#"
 SELECT execution_id,step_run_id,version,value::text,at_ms FROM visible
 WHERE series=$10 AND at_ms >= (extract(epoch FROM ($11::text::date::timestamp AT TIME ZONE $6))*1000)::bigint
 AND at_ms < (extract(epoch FROM (($11::text::date + CASE WHEN $9='month' THEN interval '1 month' ELSE interval '1 day' END) AT TIME ZONE $6))*1000)::bigint
 AND ($12::bigint IS NULL OR (at_ms,execution_id,step_run_id)<($12,$13,$14))
 ORDER BY at_ms DESC,execution_id DESC,step_run_id DESC LIMIT 101"#;

pub async fn query(
    config: &DatabaseConfig,
    scope: &TenantScope,
    book: &str,
    q: MetricsQuery,
) -> Result<Value, StoreError> {
    let mut conn = Pool::new(config.clone()).get().await.map_err(connection)?;
    conn.begin(
        "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = '10s'",
    )
    .await
    .map_err(db)?;
    let result = read(conn.client(), scope, book, q).await;
    if result.is_ok() {
        conn.commit().await.map_err(db)?
    } else {
        conn.rollback().await
    }
    result
}
async fn read(
    c: &Client,
    scope: &TenantScope,
    book: &str,
    mut q: MetricsQuery,
) -> Result<Value, StoreError> {
    let org = scope.org_id.as_str();
    let project = scope.project_id.as_str();
    let by_id = book.parse::<RunbookId>().is_ok();
    let record=c.query_opt("SELECT r.runbook_id,(SELECT max(number) FROM runbook.runbook_version v WHERE v.runbook_id=r.runbook_id),floor(extract(epoch FROM statement_timestamp())*1000)::bigint
 FROM runbook.runbook r JOIN runbook.organization USING(org_id)
 WHERE org_id=$1 AND project_id=$2 AND CASE WHEN $4 THEN r.runbook_id=$3 ELSE r.slug=$3 END",
 &[&org,&project,&book,&by_id]).await.map_err(db)?.ok_or(StoreError::NotFound)?;
    let id = record.get::<_, &str>(0);
    let latest = record.get::<_, Option<i32>>(1).map(i64::from);
    let end_ms = record.get::<_, i64>(2);
    let runs = q.bucket == "run";
    if runs {
        q.from = (end_ms - 86_400_000).to_string();
        q.to = end_ms.to_string();
    }
    let mut args: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = vec![
        &org, &project, &id, &q.from, &q.to, &q.tz, &q.status, &q.version, &q.bucket,
    ];
    let cursor = q
        .before
        .as_ref()
        .map(|v| {
            serde_json::from_str::<(i64, String, String)>(v)
                .map_err(|_| StoreError::InvalidBatch("request.invalid_query"))
        })
        .transpose()?;
    let at = cursor.as_ref().map(|t| t.0);
    let exe = cursor.as_ref().map(|t| &t.1);
    let step = cursor.as_ref().map(|t| &t.2);
    let sql = if q.key.is_some() {
        args.push(&q.key);
        args.push(&q.date);
        args.push(&at);
        args.push(&exe);
        args.push(&step);
        PAGE
    } else {
        args.push(&latest);
        if runs { RUNS } else { SUMMARY }
    };
    let rows = c
        .query(
            &format!("WITH visible AS NOT MATERIALIZED ({VISIBLE}) {sql}"),
            &args,
        )
        .await
        .map_err(db)?;
    if q.key.is_some() {
        let mut values = vec![];
        let mut next = None;
        for r in rows.iter().take(100) {
            let execution_id = r.get::<_, &str>(0);
            let step_run_id = r.get::<_, &str>(1);
            let at_ms = r.get::<_, i64>(4);
            let value: Value = decode(r.get(3))?;
            values.push(json!({"execution_id":execution_id,"step_run_id":step_run_id,"version":r.get::<_,i64>(2),"at_ms":at_ms,"value":value}));
            if values.len() == 100 && rows.len() > 100 {
                next = Some(encode(&(at_ms, execution_id, step_run_id))?)
            }
        }
        return Ok(json!({"values":values,"next":next}));
    }
    if rows.len() > 50000 {
        return Err(StoreError::InvalidBatch("metrics.range_too_large"));
    }
    let mut metrics = std::collections::BTreeMap::<String, Value>::new();
    for r in rows {
        let key = r.get::<_, String>(0);
        let output = r.get::<_, &str>(2);
        let kind = r.get::<_, &str>(5);
        let latest = if let Some(raw) = r.get::<_, Option<&str>>(7) {
            let value: Value = decode(raw)?;
            json!({"value":value,"at_ms":r.get::<_,i64>(8),"execution_id":r.get::<_,&str>(9)})
        } else {
            Value::Null
        };
        let m=metrics.entry(key.clone()).or_insert_with(||json!({"key":key,"step_id":r.get::<_,&str>(1),"output":output,
 "title":r.get::<_,Option<&str>>(3).unwrap_or(output),"unit":r.get::<_,Option<&str>>(4),"type":kind,"options":r.get::<_,Option<Vec<String>>>(6),"latest":latest.clone(),"count":0,"points":[]}));
        let Some(date) = r.get::<_, Option<&str>>(10) else {
            continue;
        };
        let n = r.get::<_, i64>(11);
        if runs {
            m["count"] = json!(n);
            let mut entry = latest.clone();
            entry["version"] = json!(r.get::<_, i64>(12));
            entry["step_run_id"] = json!(r.get::<_, &str>(13));
            m["latest"] = latest;
            m["points"]
                .as_array_mut()
                .unwrap()
                .push(json!({"date":date,"count":1,"run":entry}));
            continue;
        }
        m["count"] = json!(m["count"].as_i64().unwrap() + n);
        let mut point = json!({"date":date,"count":n});
        match kind {
            "boolean" => point["true_count"] = json!(r.get::<_, i64>(15)),
            "enum" => {
                let opts: std::collections::BTreeMap<String, i64> = decode(r.get(16))?;
                if m["options"].is_null() {
                    m["options"] = json!([])
                }
                let items = m["options"].as_array_mut().unwrap();
                for name in opts.keys() {
                    if !items.iter().any(|v| v == name) {
                        items.push(json!(name))
                    }
                }
                point["options"] = json!(opts)
            }
            _ => {
                for (key, i) in [("avg", 12), ("min", 13), ("max", 14)] {
                    point[key] = json!(r.get::<_, f64>(i))
                }
            }
        }
        m["points"].as_array_mut().unwrap().push(point);
    }
    let mut result = json!({"bucket":q.bucket,"metrics":metrics.into_values().collect::<Vec<_>>()});
    if runs {
        result["end_ms"] = json!(end_ms);
    }
    Ok(result)
}
