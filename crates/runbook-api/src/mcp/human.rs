//! Browser-only step reports. No claim reference crosses the tool boundary.
use super::*;
use runbook_core::{
    actor::{ActorPrincipal, begin_actor},
    catalog::TenantScope,
    claims,
    credentials::Principal,
    step_lookup::StepRunLookup,
};
use runbook_model::{ActorKind, ActorRef, ExecutionId, ReportRequest, ReportStatus, StepRunId};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    execution_id: ExecutionId,
    step_run_id: StepRunId,
    status: ReportStatus,
    #[serde(default)]
    outputs: runbook_model::Data,
    #[serde(default)]
    checklist: Vec<String>,
    summary: Option<String>,
    verdict: Option<runbook_model::Verdict>,
    #[serde(default)]
    evidence: Vec<String>,
}

const INVALID: &str = "step.invalid_report";
const DENIED: &str = "auth.forbidden";

/// The read and action previews share the same pinned node and live session
/// checks. Only a proposal needs to exercise the full report validator.
pub async fn inspect<B: Backends>(
    router: &Router<B>,
    session: &crate::ResolvedSession,
    sr: &StepRunId,
    input: Option<&Input>,
) -> Result<Value, &'static str> {
    let b = &router.backends;
    let record = session
        .principal
        .as_deref()
        .filter(|_| session.scopes.is_none())
        .ok_or(DENIED)?;
    let (execution, project_id) = crate::backends::org_store(b, &record.org_id)
        .step_run_execution(&record.org_id, sr)
        .await
        .map_err(|_| DENIED)?
        .ok_or(DENIED)?;
    let scope = TenantScope {
        project_id: project_id.clone(),
        org_id: record.org_id.clone(),
    };
    let store = b.execution(scope.clone());
    let work = begin_actor(&store, &b.directory(), scope, &execution)
        .await
        .map_err(|_| DENIED)?;
    let auth = |scope| {
        authorize(
            record,
            &work.runtime.directory,
            work.at_ms(),
            &project_id,
            scope,
        )
        .map_err(|_| DENIED)
    };
    let principal = auth(Scope::ExecutionsRead)?;
    let Principal::Human { ref user_id } = principal else {
        return Err(DENIED);
    };
    let state = &work.runtime.state;
    let step = &state.steps[work.step_index(sr).map_err(|_| INVALID)?];
    let node = state.node(&step.step_id).ok_or(INVALID)?;
    let runbook_spec::ir::NodeKind::Task(task) = &node.kind else {
        return Err("step.not_task");
    };
    let mut details = json!({"execution_id":execution,"project_id":project_id,"step":node.title.as_deref().unwrap_or(&node.id),"path":step.step_id,"check":task.check,"destructive":task.destructive,"status":step.status});
    let Some(input) = input else {
        return Ok(details);
    };
    auth(Scope::ExecutionsAct)?;
    let success = input.status == ReportStatus::Succeeded;
    if &input.step_run_id != sr
        || input.execution_id != execution
        || !(success || input.status == ReportStatus::Failed)
        || (input.verdict.is_some() && !(success && task.check))
        || input
            .evidence
            .iter()
            .any(|link| !link.starts_with("https://") && !link.starts_with("http://"))
    {
        return Err(INVALID);
    }
    let rendered = runbook_engine::render_step(state, sr, ActorKind::Human).map_err(|_| INVALID)?;
    if (success || !input.checklist.is_empty()) && rendered.checklist != input.checklist {
        return Err("step.checklist_incomplete");
    }
    let actor = ActorPrincipal {
        principal: crate::actor_store::principal_key(&principal),
        actor: ActorRef::Human {
            user_id: user_id.clone(),
        },
        credential_ref: record.id.to_string(),
    };
    let report = ReportRequest {
        step_run_id: sr.clone(),
        claim: runbook_model::ClaimRef {
            id: format!("clm_{}", nonce(b).ok_or(INVALID)?)
                .parse()
                .map_err(|_| INVALID)?,
            generation: 1.try_into().unwrap(),
        },
        status: input.status,
        outputs: input.outputs.clone(),
        summary: input.summary.clone(),
        verdict: input.verdict,
        evidence: input.evidence.clone(),
        logs: vec![],
        cost: None,
    };
    let appended = claims::needs_appended_logs(&work, &report)
        && claims::logs_appended(&store, &execution, sr)
            .await
            .map_err(|_| INVALID)?;
    details["revision"] = json!(step.revision);
    claims::preview_human_report(
        work,
        &actor,
        report,
        &vec![true; input.checklist.len()],
        appended,
    )
    .map_err(|e| e.code())?;
    Ok(details)
}

pub async fn complete<B: Backends>(
    router: &Router<B>,
    session: crate::ResolvedSession,
    input: Input,
    action: &str,
    revision: u64,
) -> Result<(), BackendError> {
    if session.scopes.is_some() || action.is_empty() {
        return Err(busy(DENIED));
    }
    let mut backend = assistant_reader(router, session);
    backend.assistant = Some(Some(action));
    let sr = input.step_run_id;
    let post = |op: &str, body| HttpCall::post(format!("/v1/step-runs/{sr}/{op}"), body, action);
    let claim = backend
        .call(post(
            "claim",
            json!({"session_id":claims::one_shot_session(revision),"actor":{"kind":"human"}}),
        ))
        .await?
        .body;
    let result=async {
        if !input.checklist.is_empty(){
            let ticks=input.checklist.iter().map(|title|json!({"title":title,"completed":true})).collect::<Vec<_>>();
            backend.call(post("checklist",json!({"claim":claim,"checklist":ticks}))).await?;
        }
        backend.call(post("report",json!({"step_run_id":sr,"claim":claim,"status":input.status,"summary":input.summary,"outputs":input.outputs,"verdict":input.verdict,"evidence":input.evidence,"logs":[]}))).await?;
        Ok(())
    }.await;
    if result.is_err() {
        let _ = backend.call(post("release", json!({"claim":claim}))).await;
    }
    result
}
