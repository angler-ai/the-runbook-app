use crate::{Request, executions::ExecutionApiError};
use runbook_model::{METRIC_VALUES_PATH, METRICS_PATH, run_metrics::MetricsQuery};

pub fn recognizes(path: &str) -> bool {
    [METRICS_PATH, METRIC_VALUES_PATH]
        .iter()
        .any(|p| crate::directory::match_path(p, path).is_some())
}

pub fn parse(r: &Request) -> Result<MetricsQuery, ExecutionApiError> {
    let bad = || ExecutionApiError::new(400, "request.invalid_query");
    let values = r.path.ends_with("/values");
    let mut q = MetricsQuery {
        tz: "UTC".into(),
        ..Default::default()
    };
    for (k, v) in &r.query {
        match k.as_str() {
            "from" => q.from = v.clone(),
            "to" => q.to = v.clone(),
            "tz" if runbook_spec::cron::time_zone(v).is_some() => q.tz = v.clone(),
            "bucket" if !values && v == "run" => q.bucket = v.clone(),
            "bucket" if matches!(v.as_str(), "day" | "month") => q.bucket = v.clone(),
            "version" => {
                for n in v.split('\0') {
                    q.version.push(i64::from(
                        n.parse::<u32>().ok().filter(|n| *n > 0).ok_or_else(bad)?,
                    ));
                }
            }
            "status" => {
                for s in v.split('\0') {
                    if !matches!(s, "succeeded" | "failed" | "cancelled") {
                        return Err(bad());
                    }
                    q.status.push(s.into())
                }
            }
            "key" if values && !v.is_empty() => q.key = Some(v.clone()),
            "date" if values => q.date = Some(v.clone()),
            "before" if values => q.before = Some(v.clone()),
            _ => return Err(bad()),
        }
    }
    if q.bucket == "run" {
        return (!r.query.contains_key("from") && !r.query.contains_key("to"))
            .then_some(q)
            .ok_or_else(bad);
    }
    if !q.valid_dates() || q.bucket.is_empty() || (values && (q.key.is_none() || q.date.is_none()))
    {
        return Err(bad());
    }
    Ok(q)
}
