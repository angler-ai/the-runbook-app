//! Resolve only through read routes as the person sending the message.
use super::*;
use runbook_core::authoring::AuthoringFactory;
use runbook_mcp::{
    backend::{AsyncBackend, HttpCall},
    catalog::walk,
    ops,
};

const NOT_FOUND: Error = Error(404, "assistant.subject_not_found");

pub(super) fn segment(value: &str) -> Result<&str> {
    ops::runner_segment(value).map_err(|_| NOT_FOUND)
}

pub(super) fn agent_path(runner: &str, project: &str, id: &str) -> Result<String> {
    Ok(format!(
        "/v1/runners/{}/proxy/runner/v1/projects/{}/agents/{}",
        segment(runner)?,
        segment(project)?,
        segment(id)?
    ))
}

pub(super) async fn latest_skill(
    reader: &mut impl AsyncBackend,
    project: &str,
    name: &str,
) -> Result<Option<Value>> {
    let items = walk(
        reader,
        &format!("/v1/projects/{}/skills", segment(project)?),
    )
    .await
    .map_err(|_| NOT_FOUND)?;
    Ok(items
        .into_iter()
        .find(|v| v["name"] == name && v["latest"] == true))
}

async fn lookup(reader: &mut impl AsyncBackend, s: &mut AssistantSubject) -> Result<String> {
    use AssistantSubjectKind::*;
    let id = segment(&s.id)?;
    let project = s.project_id.as_deref().map(segment).transpose()?;
    if s.runner_id.is_some() != matches!(s.kind, Agent) {
        return Err(INVALID);
    }
    let name = match s.kind {
        Runbook => {
            let rb = ops::resolve_runbook(reader, id, project)
                .await
                .map_err(|_| NOT_FOUND)?;
            let view = reader
                .call(HttpCall::get(format!("/v1/runbooks/{rb}")))
                .await
                .map_err(|_| NOT_FOUND)?
                .body;
            s.id = rb;
            view["title"]
                .as_str()
                .or_else(|| view["slug"].as_str())
                .map(str::to_owned)
        }
        Function => {
            let path = format!("/v1/projects/{}/functions", project.ok_or(NOT_FOUND)?);
            let item = match reader.call(HttpCall::get(format!("{path}/{id}"))).await {
                Ok(reply) => reply.body,
                Err(e) if e.status() == Some(404) => walk(reader, &path)
                    .await
                    .map_err(|_| NOT_FOUND)?
                    .into_iter()
                    .find(|item| item["entry"]["version"]["function_id"] == id)
                    .ok_or(NOT_FOUND)?,
                Err(_) => return Err(NOT_FOUND),
            };
            item["entry"]["name"].as_str().map(str::to_owned)
        }
        Skill => {
            let p = project.ok_or(NOT_FOUND)?;
            let item = if id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
                reader
                    .call(HttpCall::get(format!("/v1/projects/{p}/skills/{id}")))
                    .await
                    .map_err(|_| NOT_FOUND)?
                    .body
            } else {
                latest_skill(reader, p, id).await?.ok_or(NOT_FOUND)?
            };
            item["name"].as_str().map(str::to_owned)
        }
        Agent => {
            let path = agent_path(
                s.runner_id.as_deref().ok_or(INVALID)?,
                project.ok_or(NOT_FOUND)?,
                id,
            )?;
            let view = reader
                .call(HttpCall::get(path))
                .await
                .map_err(|_| NOT_FOUND)?
                .body;
            if view["id"] != id || view["project_id"] != project.unwrap_or_default() {
                return Err(NOT_FOUND);
            }
            view["name"].as_str().map(str::to_owned)
        }
    };
    name.filter(|s| !s.is_empty()).ok_or(NOT_FOUND)
}

pub(super) async fn resolve(
    router: &Router<PostgresBackends>,
    session: &ResolvedSession,
    store: &Store,
    context: &mut AssistantContext,
) -> Result<Option<Value>> {
    let Some(s) = &mut context.subject else {
        return Ok(None);
    };
    if !store.owned().await? {
        return Err(MISSING);
    }
    if !matches!(s.kind, AssistantSubjectKind::Runbook) && s.project_id.is_none() {
        s.project_id.clone_from(&context.project_id);
    }
    let mut reader = runbook_api::mcp::assistant_reader(router, session.clone());
    let name = Box::pin(lookup(&mut reader, s)).await?;
    if matches!(s.kind, AssistantSubjectKind::Runbook) {
        let p = router
            .backends
            .authoring()
            .project_for_runbook(
                &store.org.parse().map_err(|_| NOT_FOUND)?,
                &s.id.parse().map_err(|_| NOT_FOUND)?,
            )
            .await?
            .ok_or(NOT_FOUND)?
            .to_string();
        if s.project_id.as_ref().is_some_and(|v| v != &p) {
            return Err(NOT_FOUND);
        }
        s.project_id = Some(p);
    }
    context.project_id.clone_from(&s.project_id);
    context.runbook_id = matches!(s.kind, AssistantSubjectKind::Runbook).then(|| s.id.clone());
    // Do not trust the page to associate an execution or step with the selected
    // runbook. Read the actual run under the sender's current permissions.
    let execution = if let (Some(rb), Some(id)) = (&context.runbook_id, &context.execution_id)
        && segment(id).is_ok()
    {
        Box::pin(reader.call(HttpCall::get(format!("/v1/executions/{id}"))))
            .await
            .ok()
            .map(|reply| reply.body)
            .filter(|v| v["runbook_id"] == *rb && v["id"] == *id)
    } else {
        None
    };
    if execution.is_none() {
        context.execution_id = None;
    }
    if let Some(step) = &context.step_run_id
        && !execution
            .as_ref()
            .and_then(|v| v["steps"].as_array())
            .is_some_and(|steps| steps.iter().any(|v| v["id"] == *step))
    {
        context.step_run_id = None;
    }
    Ok(Some(json!(AssistantMessageSubject {
        subject: s.clone(),
        name
    })))
}
