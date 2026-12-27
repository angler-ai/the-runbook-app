//! One bounded poll per organization. Claim the local date before network IO.
use crate::{
    DatabaseConfig,
    pool::Pool,
    rows::{connection, db},
};
use runbook_core::StoreError;
use runbook_model::{OrganizationId, analytics_api::CostReportSettings};

pub async fn settings(
    config: &DatabaseConfig,
    org: &OrganizationId,
    update: Option<CostReportSettings>,
) -> Result<CostReportSettings, StoreError> {
    let conn = Pool::new(config.clone()).get().await.map_err(connection)?;
    let c = conn.client();
    if let Some(s) = update {
        c.execute("INSERT INTO runbook.cost_report_settings(org_id,channel,cadence,zone,alert,multiplier,minimum_usd)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(org_id) DO UPDATE SET channel=excluded.channel,cadence=excluded.cadence,
 zone=excluded.zone,alert=excluded.alert,multiplier=excluded.multiplier,minimum_usd=excluded.minimum_usd,due_at=now()",
 &[&org.as_str(),&s.channel,&s.cadence,&s.tz,&s.alert,&s.multiplier,&s.minimum_usd]).await.map_err(db)?;
    }
    let row = c
        .query_opt(
            "SELECT channel,cadence,zone,alert,multiplier,minimum_usd,last_error,failed_at_ms,sent_at_ms
         FROM runbook.cost_report_settings WHERE org_id=$1",
            &[&org.as_str()],
        )
        .await
        .map_err(db)?;
    Ok(row
        .map(|r| CostReportSettings {
            channel: r.get(0),
            cadence: r.get(1),
            tz: r.get(2),
            alert: r.get(3),
            multiplier: r.get(4),
            minimum_usd: r.get(5),
            last_error: r.get(6),
            failed_at_ms: r.get(7),
            sent_at_ms: r.get(8),
        })
        .unwrap_or_default())
}

pub async fn claim(
    config: &DatabaseConfig,
    at_ms: Option<i64>,
) -> Result<Vec<Message>, StoreError> {
    let conn = Pool::new(config.clone()).get().await.map_err(connection)?;
    let rows = conn
        .client()
        .query(include_str!("cost_reports.sql"), &[&at_ms])
        .await
        .map_err(db)?;
    let mut messages = Vec::new();
    for row in rows {
        let kind: &str = row.get(1);
        let date: &str = row.get(2);
        let amount: f64 = row.get(3);
        let from: String = row.get(4);
        let previous: f64 = row.get(5);
        let multiplier: f64 = row.get(10);
        let text = if kind == "alert" {
            format!(
                "Spend on {date} is ${amount:.2} so far, more than {multiplier} times the 14-day daily average of ${previous:.2}."
            )
        } else {
            let period = if kind == "weekly" {
                format!("Weekly cost report for {from} through {date}")
            } else {
                format!("Daily cost report for {date}")
            };
            let change = amount - previous;
            let direction = if change < 0. { "down" } else { "up" };
            let delta = if change == 0. {
                "unchanged".to_owned()
            } else if previous == 0. {
                format!("{direction} ${:.2}", change.abs())
            } else {
                format!(
                    "{direction} ${:.2} ({:.1}%)",
                    change.abs(),
                    100. * change.abs() / previous
                )
            };
            format!("{period}: ${amount:.2}, {delta} from the previous period (${previous:.2}).")
        };
        messages.push(Message {
            channel: row.get(0),
            text,
            from,
            to: date.to_owned(),
            org: row.get(6),
            day: row.get(7),
            kind: row.get(8),
            zone: row.get(9),
            attempt: row.get(11),
        });
    }
    Ok(messages)
}

#[derive(Clone)]
pub struct Message {
    pub channel: String,
    pub text: String,
    pub from: String,
    pub to: String,
    pub zone: String,
    org: String,
    day: String,
    kind: String,
    attempt: i32,
}
pub enum Delivery<'a> {
    Sent,
    Refused(&'a str),
    Unknown,
}

pub async fn record(
    config: &DatabaseConfig,
    m: &Message,
    outcome: Delivery<'_>,
    at_ms: Option<i64>,
) -> Result<(), StoreError> {
    let conn = Pool::new(config.clone()).get().await.map_err(connection)?;
    let (error, retry) = match outcome {
        Delivery::Sent => (None, false),
        Delivery::Unknown => (Some("delivery_unknown"), false),
        Delivery::Refused(code) => (Some(code), true),
    };
    // A non-null retry_at reopens this local day only. A crash or uncertain
    // response leaves the original reservation closed.
    conn.client().execute("WITH clock AS (SELECT coalesce(to_timestamp($1::bigint/1000.0),now()) AS instant),
      saved AS (UPDATE runbook.cost_report_delivery SET retry_at=CASE WHEN $2 THEN instant+interval '10 minutes'*power(2,least(attempts-1,3)) END
      FROM clock WHERE org_id=$3 AND local_day=$4::text::date AND kind=$5 AND attempts=$6 RETURNING org_id)
      UPDATE runbook.cost_report_settings s SET
      last_error=coalesce($7::text,last_error),
      failed_at_ms=CASE WHEN $7 IS NOT NULL THEN (extract(epoch FROM instant)*1000)::bigint ELSE failed_at_ms END,
      sent_at_ms=CASE WHEN $7 IS NULL THEN (extract(epoch FROM instant)*1000)::bigint ELSE sent_at_ms END
      FROM clock,saved WHERE s.org_id=saved.org_id",
      &[&at_ms,&retry,&m.org,&m.day,&m.kind,&m.attempt,&error]).await.map_err(db)?;
    Ok(())
}
