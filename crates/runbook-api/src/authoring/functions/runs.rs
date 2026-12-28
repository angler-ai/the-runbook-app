//! Function attempts use the same project authority as execution reads.
//! Extra sources are explicitly enabled by the authenticated caller's grants.
use super::*;
use crate::function_runner::scrub_value;
use runbook_core::{ExecutionStore, claims::ClaimStore, start::StartStore};
use runbook_model::function_runs::*;

pub(super) async fn read<B: Backends>(
    backends: &B,
    r: &Request,
    tenant: &TenantScope,
    now: i64,
    mut q: FunctionRunQuery,
) -> Result<StoredResponse, Error> {
    let detail_query = q.id.is_some();
    let invalid = || error(r, 400, "request.invalid_query");
    let mut limit = 25;
    let mut cursor = None;
    let mut hours = 168;
    for (key, v) in &r.query {
        if detail_query || v.is_empty() || v.len() > 128 {
            return Err(invalid());
        }
        match key.as_str() {
            "range" => {
                hours = match v.as_str() {
                    "24h" => 24,
                    "7d" => 168,
                    "30d" => 720,
                    _ => return Err(invalid()),
                }
            }
            "status"
                if matches!(
                    v.as_str(),
                    "queued"
                        | "running"
                        | "succeeded"
                        | "failed"
                        | "cancelled"
                        | "timed_out"
                        | "expired"
                        | "blocked"
                        | "skipped"
                        | "waiting"
                        | "ready"
                ) =>
            {
                q.status = Some(v.clone())
            }
            "version" if v == "draft" || v.parse::<u32>().is_ok_and(|n| n > 0) => {
                q.version = Some(v.clone())
            }
            "runbook" => q.runbook = Some(v.clone()),
            "limit" => {
                limit = v
                    .parse::<usize>()
                    .ok()
                    .filter(|n| (1..=100).contains(n))
                    .ok_or_else(invalid)?
            }
            "cursor" => {
                let (t, i) = v.split_once('.').ok_or_else(invalid)?;
                if i.is_empty() {
                    return Err(invalid());
                }
                cursor = Some((t.parse::<i64>().map_err(|_| invalid())?, i));
            }
            _ => return Err(invalid()),
        }
    }
    if !detail_query {
        q.since = now.saturating_sub(hours * 3600000);
    }
    let mut rows = backends
        .function_runs(tenant, q)
        .await
        .map_err(|e| match e {
            StoreError::InvalidBatch("execution.history_expired") => {
                error(r, 410, "execution.history_expired")
            }
            _ => store_error(r, e),
        })?;
    if detail_query {
        let mut detail = rows
            .pop()
            .ok_or_else(|| error(r, 404, "resource.not_found"))?;
        if detail.run.source != "webhook" && detail.run.execution_id.is_some() {
            step_data(backends, r, tenant, &mut detail).await?;
        }
        detail.inputs = scrub_value(detail.inputs);
        detail.outputs = scrub_value(detail.outputs);
        detail.logs = runbook_core::redact::redact_lines(detail.logs);
        return Ok(response(200, json!(detail)));
    }
    let truncated = rows.len() > MAX_FUNCTION_RUNS;
    rows.truncate(MAX_FUNCTION_RUNS);
    let metrics = metrics(&rows);
    let mut items: Vec<_> = rows
        .into_iter()
        .map(|d| d.run)
        .filter(|row| cursor.is_none_or(|c| (row.at_ms, row.id.as_str()) < c))
        .take(limit + 1)
        .collect();
    let next_cursor = (items.len() > limit).then(|| {
        let last = &items[limit - 1];
        format!("{}.{}", last.at_ms, last.id)
    });
    items.truncate(limit);
    Ok(response(
        200,
        json!(FunctionRunPage {
            items,
            next_cursor,
            metrics,
            truncated
        }),
    ))
}

fn metrics(rows: &[FunctionRunDetail]) -> Vec<FunctionRunMetrics> {
    let mut groups = BTreeMap::<_, Vec<_>>::new();
    for d in rows {
        groups.entry(d.run.version).or_default().push(&d.run);
    }
    groups
        .into_iter()
        .rev()
        .map(|(version, items)| {
            let mut times = Vec::new();
            let mut exit_codes = BTreeMap::new();
            let (mut failures, mut finished) = (0, 0);
            for row in &items {
                if let Some(ms) = row.duration_ms {
                    times.push(ms);
                }
                *exit_codes
                    .entry(
                        row.exit_code
                            .map_or_else(|| "unknown".into(), |n| n.to_string()),
                    )
                    .or_default() += 1;
                match row.status.as_str() {
                    "failed" | "timed_out" | "expired" => {
                        failures += 1;
                        finished += 1;
                    }
                    "succeeded" => finished += 1,
                    _ => {}
                }
            }
            times.sort_unstable();
            let n = times.len();
            let median_ms = (n > 0).then(|| (times[(n - 1) / 2] as f64 + times[n / 2] as f64) / 2.);
            FunctionRunMetrics {
                version,
                runs: items.len(),
                failure_rate: (finished > 0).then(|| f64::from(failures) / f64::from(finished)),
                median_ms,
                slowest_ms: times.last().copied(),
                exit_codes,
            }
        })
        .collect()
}

async fn step_data<B: Backends>(
    b: &B,
    r: &Request,
    tenant: &TenantScope,
    d: &mut FunctionRunDetail,
) -> Result<(), Error> {
    use runbook_engine::Event;
    let missing = || error(r, 404, "resource.not_found");
    let execution = d.run.execution_id.as_ref().ok_or_else(missing)?;
    let sr = d.run.step_run_id.as_ref().ok_or_else(missing)?;
    let seq = d
        .run
        .id
        .split_once('-')
        .and_then(|(_, seq)| seq.parse::<u64>().ok())
        .ok_or_else(missing)?;
    let store = b.execution(tenant.clone());
    let map = |e| match e {
        StoreError::InvalidBatch("test.expired") | StoreError::NotFound => {
            error(r, 410, "execution.history_expired")
        }
        _ => store_error(r, e),
    };
    let mut run = store.load(execution).await.map_err(map)?;
    let record = store
        .start_record(execution)
        .await
        .map_err(map)?
        .ok_or_else(missing)?;
    // A report belongs only to the preceding claim. Appended log lines in
    // older histories are step-wide and have no claim identifier.
    for envelope in run.events.iter().filter(|e| e.seq > seq) {
        match &envelope.event {
            Event::StepReported {
                step_run_id,
                report,
            }
            | Event::FunctionTransientReported {
                step_run_id,
                report,
            } if step_run_id == sr => {
                d.outputs = json!(report.outputs);
                d.logs.clone_from(&report.logs);
                break;
            }
            Event::StepClaimed { step_run_id, .. }
            | Event::FunctionRecoveryClaimed { step_run_id, .. }
                if step_run_id == sr =>
            {
                break;
            }
            _ => {}
        }
    }
    let lines = store
        .read_logs(execution, sr, 0, 10_001)
        .await
        .map_err(map)?;
    d.logs_truncated = lines.len() > 10_000;
    d.logs
        .splice(0..0, lines.into_iter().take(10_000).map(|(_, line)| line));
    // Evaluate with the sealed snapshot and history through this claim, so
    // subsequent amendments and retries cannot change the displayed input.
    run.events.retain(|e| e.seq <= seq);
    run.revision = seq;
    let state = crate::executions::restore_state(&store, &record, &run)
        .await
        .map_err(|e| error(r, e.status, e.code))?;
    let step = state
        .steps
        .iter()
        .find(|s| s.id.as_ref() == Some(sr))
        .ok_or_else(missing)?;
    let node = state.node(&step.step_id).ok_or_else(missing)?;
    let runbook_spec::ir::NodeKind::Task(task) = &node.kind else {
        return Err(missing());
    };
    if let Ok((inputs, _)) = runbook_engine::function_arguments(&state, step, node, task) {
        d.inputs = inputs;
    }
    Ok(())
}
