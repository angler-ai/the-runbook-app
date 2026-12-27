//! R0-4: the runner's ready listing (`runbook.runner_ready_steps`): one row
//! per ready step aimed at a runner agent, kept in the execution commit so
//! it never disagrees with the run's projection.
use crate::{
    PostgresRunners,
    rows::{db, int},
};
use runbook_core::{ExecutionProjection, StoreError, catalog::TenantScope, runners::RunnerError};
use runbook_model::*;

pub(crate) async fn sync(
    c: &tokio_postgres::Client,
    scope: &TenantScope,
    execution: &ExecutionId,
    projection: &ExecutionProjection,
) -> Result<(), StoreError> {
    c.execute(
        "DELETE FROM runbook.runner_ready_steps WHERE execution_id = $1",
        &[&execution.as_str()],
    )
    .await
    .map_err(db)?;
    for step in &projection.steps {
        let Some(runner) = &step.runner else { continue };
        let Some(ready_at) = runner.indexed_at(step.status) else {
            continue;
        };
        let decision = runner
            .decision
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| StoreError::Backend("postgres.encode_failed"))?;
        let function_target = runner
            .function
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| StoreError::Backend("postgres.encode_failed"))?;
        c.execute(
            "INSERT INTO runbook.runner_ready_steps (step_run_id, execution_id, org_id, project_id, \
             agent_id, ready_at_ms, max_cost_micro_usd, decision, function_target) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
            &[
                &step.step_run_id.as_str(),
                &execution.as_str(),
                &scope.org_id.as_str(),
                &scope.project_id.as_str(),
                &runner.agent_id,
                &ready_at,
                &runner
                    .max_cost_usd
                    .map(|usd| (usd * 1.0e6).round() as i64),
                &decision,
                &function_target,
            ],
        )
        .await
        .map_err(db)?;
    }
    Ok(())
}

impl PostgresRunners {
    /// Ready steps of the install's agents in one group, oldest first.
    pub(crate) async fn ready_steps_query(
        &self,
        install: &RunnerInstallId,
        group: &RunnerGroupId,
        project: Option<&ProjectId>,
        after: Option<(i64, &StepRunId)>,
        limit: u64,
        protocols: runbook_core::runners::ReadyProtocols,
    ) -> Result<Vec<ReadyStepView>, RunnerError> {
        let conn = self.conn().await?;
        let rows = conn
            .client()
            .query(
                concat!("SELECT r.step_run_id, r.execution_id, r.project_id, r.agent_id, r.ready_at_ms,
                    r.max_cost_micro_usd, r.decision, r.function_target
                 FROM (
                    SELECT step_run_id, execution_id, org_id, project_id, agent_id, ready_at_ms, max_cost_micro_usd, decision, function_target
                        FROM runbook.runner_ready_steps ready
                        WHERE NOT EXISTS (SELECT FROM runbook.draft_test t WHERE t.execution_id=ready.execution_id
                            AND t.expires_at_ms<=extract(epoch FROM statement_timestamp())*1000)
                    UNION ALL
                    SELECT id, 'exe_' || substring(id FROM 4), org_id, project_id, 'function',
                        requested_at_ms, NULL, NULL, (payload::jsonb->'execution')::text
                        FROM runbook.function_draft_test
                        WHERE $8::bigint IS NOT NULL AND payload IS NOT NULL AND group_id=$2
                        AND expires_at_ms>(extract(epoch from statement_timestamp())*1000)::bigint
                        AND result::jsonb->'claim'='null'::jsonb
                 ) r JOIN runbook.runner_groups g ON g.id = $2 AND g.install_id = $1 AND g.org_id=r.org_id
                 WHERE ($3::text IS NULL OR r.project_id = $3)
                 AND (($8::bigint IS NOT NULL AND r.function_target IS NOT NULL
                    AND g.kind = 'native' AND r.function_target::jsonb->>'group_id' = g.id
                    AND EXISTS (SELECT 1 FROM runbook.runner_runners worker
                        WHERE worker.install_id = $1 AND worker.group_id = $2
                        AND worker.kind = 'native' AND worker.status = 'ready' AND worker.capacity > 0
                        AND worker.last_heartbeat_at_ms > $8
                        AND coalesce(worker.function_seen_at_ms, worker.last_heartbeat_at_ms) > $8
                        AND worker.function_capability::jsonb->>'protocol_version' = '1'
                        AND (worker.function_capability::jsonb->'environments'
                            @> jsonb_build_array(r.function_target::jsonb->'environment')
                            -- Only published steps may surface for terminal rejection.
                            -- An explicit retirement also applies to custom pins.
                            OR (left(r.step_run_id, 13) <> 'sr_0000000000'
                                AND worker.function_capability::jsonb->'catalog' @>
                                    jsonb_build_array(jsonb_build_object('pin',r.function_target::jsonb->'environment',
                                                                         'status','retired')))
                            -- Infer removal only from stable, complete group observations.
                            OR (left(r.step_run_id, 13) <> 'sr_0000000000'
                                AND r.function_target::jsonb->'environment'->>'environment_id' LIKE 'builtin:%'
                                AND NOT EXISTS (SELECT 1 FROM runbook.runner_runners peer
                                    WHERE peer.install_id=$1 AND peer.group_id=$2 AND peer.kind='native'
                                    AND peer.last_heartbeat_at_ms >= $10::bigint
                                    AND (peer.function_inactive_since_ms IS NULL OR peer.function_inactive_since_ms >= $10)
                                    AND (peer.status='ready' AND peer.capacity>0
                                        AND peer.last_heartbeat_at_ms > $8 AND peer.function_seen_at_ms > $8
                                        AND peer.function_seen_at_ms - peer.function_catalog_since_ms >= $9
                                        AND peer.function_capability::jsonb->>'protocol_version'='1'
                                        AND jsonb_array_length(peer.function_capability::jsonb->'catalog')>0
                                        AND NOT peer.function_capability::jsonb->'catalog' @>
                                            jsonb_build_array(jsonb_build_object('pin',r.function_target::jsonb->'environment'))
                                        AND NOT peer.function_capability::jsonb->'environments' @>
                                            jsonb_build_array(r.function_target::jsonb->'environment')) IS NOT TRUE))))
                    AND EXISTS (SELECT 1 FROM runbook.function_policy p
                        WHERE p.org_id=r.org_id AND p.project_id=r.project_id
                            AND p.body::jsonb->>'enabled' = 'true' AND p.body::jsonb->>'group_id'=g.id))
                 OR (r.function_target IS NULL AND EXISTS (SELECT 1 FROM runbook.runner_agents a
                     WHERE a.org_id = r.org_id AND a.agent_id = r.agent_id
                     AND a.install_id = $1 AND a.group_id = $2 AND a.project_id = r.project_id)))
                 AND (r.decision IS NULL OR (r.ready_at_ms <= extract(epoch from statement_timestamp()) * 1000
                    AND EXISTS (SELECT 1 FROM runbook.runner_runners worker WHERE worker.install_id = $1
                        AND worker.group_id = $2 AND worker.decision_v1 AND worker.last_heartbeat_at_ms > $7::bigint)))
                 AND ($4::bigint IS NULL OR (r.ready_at_ms, r.step_run_id) > ($4, $5::text))
                 AND ", crate::agent_directory::group_allows!("g.id", "r.project_id"), "
                 ORDER BY r.ready_at_ms, r.step_run_id LIMIT $6"),
                &[
                    &install.as_str(),
                    &group.as_str(),
                    &project.map(ProjectId::as_str),
                    &after.map(|(at, _)| at),
                    &after.map(|(_, id)| id.as_str()),
                    &int(limit).map_err(RunnerError::Store)?,
                    &protocols.decision_since,
                    &protocols.function_since,
                    &runbook_core::function_admission::CATALOG_STABILITY_MS,
                    &protocols.function_since.map(|since| since.saturating_sub(
                        runbook_core::function_admission::MAX_PROBE_AGE_MS - runbook_core::runners::HEARTBEAT_STALE_MS
                    )),
                ],
            )
            .await
            .map_err(|e| RunnerError::Store(db(e)))?;
        let decode = |_| RunnerError::Store(StoreError::Backend("postgres.decode_failed"));
        rows.iter()
            .map(|row| {
                let decision = row
                    .get::<_, Option<&str>>(6)
                    .map(serde_json::from_str)
                    .transpose()
                    .map_err(|_| {
                        RunnerError::Store(StoreError::Backend("postgres.decode_failed"))
                    })?;
                let function = row
                    .get::<_, Option<&str>>(7)
                    .map(serde_json::from_str)
                    .transpose()
                    .map_err(|_| {
                        RunnerError::Store(StoreError::Backend("postgres.decode_failed"))
                    })?;
                Ok(ReadyStepView {
                    kind: if function.is_some() {
                        RunnerWorkKind::Function
                    } else if decision.is_some() {
                        RunnerWorkKind::Decision
                    } else {
                        RunnerWorkKind::Step
                    },
                    decision,
                    function,
                    step_run_id: row.get::<_, &str>(0).parse().map_err(decode)?,
                    execution_id: row.get::<_, &str>(1).parse().map_err(decode)?,
                    project_id: row.get::<_, &str>(2).parse().map_err(decode)?,
                    agent_id: row.get(3),
                    ready_at: row.get(4),
                    max_cost_usd: row
                        .get::<_, Option<i64>>(5)
                        .map(|micros| micros as f64 / 1.0e6),
                })
            })
            .collect()
    }
}
