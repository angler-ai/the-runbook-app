//! Authoring operations shared by the CLI (`list`, `get`, `pull`, `push`,
//! `publish`) and the MCP tools, so both interfaces send the same requests.
//!
//! Drafts are saved and published with the ETag of the draft revision the
//! caller expects (`If-Match`). A caller that names an expected revision gets
//! `412 catalog.draft_conflict` without any write when the draft has moved.
use crate::backend::{AsyncBackend, BackendError, HttpCall};
use serde_json::{Value, json};

/// Pages walked when resolving a slug (100 runbooks each).
const MAX_PAGES: usize = 100;

#[derive(Clone, Debug, PartialEq)]
pub struct Draft {
    pub runbook_id: String,
    pub source: String,
    pub revision: u64,
    pub etag: String,
}

/// A project ID or slug, or a runbook slug, used as one path segment.
pub fn check_segment<'a>(what: &str, value: &'a str) -> Result<&'a str, BackendError> {
    let ok = !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok {
        Ok(value)
    } else {
        Err(BackendError::Usage(format!("invalid {what}: '{value}'")))
    }
}

pub fn is_runbook_id(value: &str) -> bool {
    value.starts_with("rb_")
}

pub fn search_docs_call(query: &str) -> HttpCall {
    HttpCall::get("/v1/docs/search").query("q", query)
}

pub fn read_doc_call(path: &str, section: Option<&str>) -> HttpCall {
    let call = HttpCall::get("/v1/docs/read").query("path", path);
    match section {
        Some(section) => call.query("section", section),
        None => call,
    }
}

pub async fn list_runbooks<B: AsyncBackend + ?Sized>(
    b: &mut B,
    project: &str,
    limit: Option<u32>,
    cursor: Option<&str>,
) -> Result<Value, BackendError> {
    let project = check_segment("project", project)?;
    let mut call = HttpCall::get(format!("/v1/projects/{project}/runbooks"));
    if let Some(limit) = limit {
        call = call.query("limit", limit.to_string());
    }
    if let Some(cursor) = cursor {
        call = call.query("cursor", cursor);
    }
    Ok(b.call(call).await?.body)
}

/// Filter only the displayed page. Keep the server cursor even on an
/// archived-only page, and leave slug resolution and sync unchanged.
pub fn visible_runbooks(mut page: Value, include_archived: bool) -> Value {
    if !include_archived && let Some(items) = page["items"].as_array_mut() {
        items.retain(|item| item["archived"] != true);
    }
    page
}

/// The catalog entry with this slug, walking every page of the project.
pub async fn find_by_slug<B: AsyncBackend + ?Sized>(
    b: &mut B,
    project: &str,
    slug: &str,
) -> Result<Option<Value>, BackendError> {
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_PAGES {
        let page = list_runbooks(b, project, Some(100), cursor.as_deref()).await?;
        if let Some(found) = page["items"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|item| item["slug"].as_str() == Some(slug))
        {
            return Ok(Some(found.clone()));
        }
        match page["next_cursor"].as_str() {
            Some(next) if !next.is_empty() => cursor = Some(next.to_owned()),
            _ => return Ok(None),
        }
    }
    Ok(None)
}

/// An `rb_` ID as given, or a slug looked up in `project`.
pub async fn resolve_runbook<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook: &str,
    project: Option<&str>,
) -> Result<String, BackendError> {
    let runbook = check_segment("runbook", runbook)?;
    if is_runbook_id(runbook) {
        return Ok(runbook.to_owned());
    }
    let project = project.ok_or_else(|| {
        BackendError::Usage(format!(
            "'{runbook}' is a slug; pass the project to look it up, or use the rb_ ID"
        ))
    })?;
    find_by_slug(b, project, runbook)
        .await?
        .and_then(|item| item["runbook_id"].as_str().map(str::to_owned))
        .ok_or_else(|| {
            BackendError::problem(
                404,
                "resource.not_found",
                format!("no runbook '{runbook}' in project '{project}'"),
            )
        })
}

/// Catalog entry plus the identity of the latest published version, its
/// input schema (`input_schema`, the start form's JSON Schema) and its step
/// outline (`outline: {steps, finally}`, titles only; CLI3). All three are
/// null when nothing is published yet; the schema and outline are also null
/// when the form cannot be read (the outline alone for an older server). The source is not included. The
/// form is read at the version's `rbv_` ID, so all three describe the same
/// version even if another is published meanwhile.
pub async fn get_runbook<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook_id: &str,
) -> Result<Value, BackendError> {
    let mut view = b
        .call(HttpCall::get(format!("/v1/runbooks/{runbook_id}")))
        .await?
        .body;
    let latest = match b
        .call(HttpCall::get(format!(
            "/v1/runbooks/{runbook_id}/versions/latest"
        )))
        .await
    {
        Ok(reply) => json!({
            "runbook_version_id": reply.body["runbook_version_id"],
            "runbook_version": reply.body["runbook_version"],
        }),
        Err(BackendError::Problem { status: 404, .. }) => Value::Null,
        Err(e) => return Err(e),
    };
    // The form is extra detail: a read that fails (or a version the server
    // cannot build a form for) leaves both null rather than failing the
    // call, and an older server's form without `steps` has no outline.
    let (input_schema, outline) = match latest["runbook_version_id"].as_str() {
        Some(rbv) => {
            let rbv = check_segment("version", rbv)?;
            match b
                .call(HttpCall::get(format!(
                    "/v1/runbooks/{runbook_id}/versions/{rbv}/form"
                )))
                .await
            {
                Ok(reply) => {
                    let form = reply.body;
                    let outline = if form.get("steps").is_some_and(|s| !s.is_null()) {
                        json!({"steps": form["steps"], "finally": form["finally"]})
                    } else {
                        Value::Null
                    };
                    (form["inputs"].clone(), outline)
                }
                Err(_) => (Value::Null, Value::Null),
            }
        }
        None => (Value::Null, Value::Null),
    };
    if let Value::Object(map) = &mut view {
        map.insert("latest_version".into(), latest);
        map.insert("input_schema".into(), input_schema);
        map.insert("outline".into(), outline);
    }
    Ok(view)
}

/// Ask for a page summary. Asking twice is safe, so it carries no key.
pub fn summarize_call(org: &str, subject: Value, refresh: bool) -> HttpCall {
    let mut call = HttpCall::get(format!("/v1/orgs/{org}/summaries"));
    call.method = "POST";
    call.body = Some(json!({"subject": subject, "refresh": refresh}));
    call
}

/// What a refused summary means and what to do.
pub fn summary_hint(code: &str) -> Option<&'static str> {
    Some(match code {
        "summaries.disabled" => {
            "Summaries are off. An organization admin can turn them on in the assistant settings."
        }
        "summaries.busy" => "Too many summaries are being written. Try again shortly.",
        "assistant.budget_reached" => {
            "The spending limit for the assistant and summaries is reached. An organization admin can change it."
        }
        "assistant.profile_unavailable" => {
            "The model profile for summaries is unavailable. Ask an organization admin to check the assistant settings."
        }
        "assistant.model_failed" | "assistant.model_unavailable" | "assistant.length" => {
            "The model could not write a summary. Try again later."
        }
        _ => return None,
    })
}

/// One stored version with its source (`VersionSourceView`); `selector` is
/// a version number, an `rbv_` ID or `latest`.
pub async fn get_version<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook_id: &str,
    selector: &str,
) -> Result<Value, BackendError> {
    let selector = check_segment("version", selector)?;
    Ok(b.call(HttpCall::get(format!(
        "/v1/runbooks/{runbook_id}/versions/{selector}"
    )))
    .await?
    .body)
}

/// Every published version of a runbook, newest first as the API orders
/// them (`VersionView`: ID, number, Git branch and commit; no source).
pub async fn list_versions<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook_id: &str,
) -> Result<Vec<Value>, BackendError> {
    let runbook_id = check_segment("runbook", runbook_id)?;
    crate::catalog::walk(b, &format!("/v1/runbooks/{runbook_id}/versions")).await
}

pub async fn get_draft<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook_id: &str,
) -> Result<Draft, BackendError> {
    let reply = b
        .call(HttpCall::get(format!("/v1/runbooks/{runbook_id}/draft")))
        .await?;
    let malformed = || BackendError::Transport("malformed draft response".into());
    Ok(Draft {
        runbook_id: reply.body["runbook_id"]
            .as_str()
            .unwrap_or(runbook_id)
            .to_owned(),
        source: reply.body["source"]
            .as_str()
            .ok_or_else(malformed)?
            .to_owned(),
        revision: reply.body["revision"].as_u64().ok_or_else(malformed)?,
        etag: reply.etag.ok_or_else(malformed)?,
    })
}

pub fn expect_revision(draft: &Draft, expected: Option<u64>) -> Result<(), BackendError> {
    match expected {
        Some(expected) if expected != draft.revision => Err(BackendError::problem(
            412,
            "catalog.draft_conflict",
            format!(
                "the draft of {} is at revision {}, not {expected}; reload it and reapply your change",
                draft.runbook_id, draft.revision
            ),
        )),
        _ => Ok(()),
    }
}

/// Create a runbook in `project` from `source` (its slug is `metadata.id`).
pub async fn create_runbook<B: AsyncBackend + ?Sized>(
    b: &mut B,
    project: &str,
    source: &str,
    key: &str,
) -> Result<Value, BackendError> {
    let project = check_segment("project", project)?;
    Ok(b.call(HttpCall::post(
        format!("/v1/projects/{project}/runbooks"),
        json!({"source": source}),
        key,
    ))
    .await?
    .body)
}

/// Save `source` as the next draft revision. With `expected`, the save only
/// applies on top of that revision.
pub async fn save_draft<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook_id: &str,
    source: &str,
    expected: Option<u64>,
    key: &str,
) -> Result<Value, BackendError> {
    let draft = get_draft(b, runbook_id).await?;
    expect_revision(&draft, expected)?;
    save_over(b, &draft, source, key).await
}

/// Save `source` on top of `draft` (its ETag is the precondition).
pub async fn save_over<B: AsyncBackend + ?Sized>(
    b: &mut B,
    draft: &Draft,
    source: &str,
    key: &str,
) -> Result<Value, BackendError> {
    let call = HttpCall::write(
        "PATCH",
        format!("/v1/runbooks/{}/draft", draft.runbook_id),
        json!({"source": source}),
        key,
    )
    .if_match(draft.etag.clone());
    Ok(b.call(call).await?.body)
}

/// Review and publish the current draft, or the caller's selected revision.
pub async fn publish<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook_id: &str,
    expected: Option<u64>,
    key: &str,
    review_only: bool,
) -> Result<(u64, Value), BackendError> {
    let draft = get_draft(b, runbook_id).await?;
    expect_revision(&draft, expected)?;
    publish_draft(b, runbook_id, &draft, key, review_only).await
}

// MCP uses the source of this exact revision for the graph, even if a new
// revision is saved while the publish request is in flight.
pub(crate) async fn publish_draft<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook_id: &str,
    draft: &Draft,
    key: &str,
    review_only: bool,
) -> Result<(u64, Value), BackendError> {
    let path = format!("/v1/runbooks/{runbook_id}/publish-review");
    let prepare = HttpCall {
        method: "POST",
        body: Some(json!({})),
        ..HttpCall::get(&path)
    }
    .if_match(&draft.etag);
    let (review, call) = match b.call(prepare).await {
        Ok(reply) => {
            let view = reply.body;
            let mut summary = json!({
                "base_version_id": view["base_version_id"],
                "classification": view["classification"],
                "reasons": view["reasons"],
                "disposition": view["disposition"],
                "diagnostics": view["diagnostics"],
                "blockers": view["blockers"],
                "warnings": view["warnings"],
            });
            if view["disposition"] == "blocked" || !view["review_token"].is_string() {
                return Ok((
                    draft.revision,
                    json!({
                        "status":"blocked", "runbook_id":runbook_id, "draft_revision":draft.revision, "review":summary,
                    }),
                ));
            }
            if review_only {
                summary["functions"] = view["functions"].clone();
                return Ok((
                    draft.revision,
                    json!({
                        "status":"reviewed", "runbook_id":runbook_id, "draft_revision":draft.revision, "review":summary,
                    }),
                ));
            }
            (
                summary,
                HttpCall::post(
                    format!("{path}/confirm"),
                    json!({"review_token":view["review_token"]}),
                    key,
                )
                .if_match(&draft.etag),
            )
        }
        Err(BackendError::Problem {
            status: 422, code, ..
        }) if code == "function.review_not_required" => {
            let summary = json!({"disposition":"direct"});
            if review_only {
                return Ok((
                    draft.revision,
                    json!({
                        "status":"reviewed", "runbook_id":runbook_id, "draft_revision":draft.revision, "review":summary,
                    }),
                ));
            }
            (
                summary,
                HttpCall::post(
                    format!("/v1/runbooks/{runbook_id}/versions"),
                    json!({}),
                    key,
                )
                .if_match(&draft.etag),
            )
        }
        Err(e) => return Err(e),
    };
    // A lost confirm response is replayable only with the exact seal, ETag and key.
    let mut result = match b.call(call.clone()).await {
        Err(BackendError::Transport(_)) => b.call(call).await?,
        answer => answer?,
    }
    .body;
    let queued = result["status"] == "open" && result["proposal_id"].is_string();
    result["status"] = json!(if queued {
        "approval_requested"
    } else {
        "published"
    });
    result["runbook_id"] = json!(runbook_id);
    result["draft_revision"] = json!(draft.revision);
    result["review"] = review;
    Ok((draft.revision, result))
}

/// Confirm the credential may publish in the runbook's project without
/// changing anything. There is no token-introspection route, but the
/// publish route authorizes the credential's scopes and project role before
/// it reads replay records or the draft precondition: without `If-Match` an
/// authorized caller gets `428 request.if_match_required` (a Git-managed
/// runbook `409 runbook.git_managed`), and nothing is written either way.
pub async fn probe_publish<B: AsyncBackend + ?Sized>(
    b: &mut B,
    runbook_id: &str,
) -> Result<(), BackendError> {
    let key = b.random_token()?;
    let call = HttpCall::post(
        format!("/v1/runbooks/{runbook_id}/versions"),
        json!({}),
        key,
    );
    match b.call(call).await {
        Err(BackendError::Problem {
            status: 428, code, ..
        }) if code == "request.if_match_required" => Ok(()),
        Err(BackendError::Problem {
            status: 409, code, ..
        }) if code == "runbook.git_managed" => Ok(()),
        Err(e) => Err(e),
        Ok(_) => Err(BackendError::Transport(
            "the publish permission check was unexpectedly accepted".into(),
        )),
    }
}

/// Compile without saving. With a project, skills, users, teams and
/// variables resolve against it.
pub async fn validate<B: AsyncBackend + ?Sized>(
    b: &mut B,
    source: &str,
    project: Option<&str>,
    key: &str,
) -> Result<Value, BackendError> {
    let mut body = json!({"source": source});
    if let Some(project) = project {
        body["project"] = json!(check_segment("project", project)?);
    }
    Ok(b.call(HttpCall::post("/v1/validate", body, key))
        .await?
        .body)
}

/// The draft write view without the echoed source.
pub fn without_source(mut view: Value) -> Value {
    if let Value::Object(map) = &mut view {
        map.remove("source");
    }
    view
}

/// Synchronous wrappers over a blocking [`Backend`] (the CLI), with the
/// same names and arguments as the async operations above.
pub mod blocking {
    use super::Draft;
    pub use super::{
        check_segment, expect_revision, is_runbook_id, visible_runbooks, without_source,
    };
    use crate::backend::{Backend, BackendError, Blocking, block_on};
    use serde_json::Value;

    pub fn list_runbooks(
        b: &mut dyn Backend,
        project: &str,
        limit: Option<u32>,
        cursor: Option<&str>,
    ) -> Result<Value, BackendError> {
        block_on(super::list_runbooks(
            &mut Blocking(b),
            project,
            limit,
            cursor,
        ))
    }
    pub fn find_by_slug(
        b: &mut dyn Backend,
        project: &str,
        slug: &str,
    ) -> Result<Option<Value>, BackendError> {
        block_on(super::find_by_slug(&mut Blocking(b), project, slug))
    }
    pub fn resolve_runbook(
        b: &mut dyn Backend,
        runbook: &str,
        project: Option<&str>,
    ) -> Result<String, BackendError> {
        block_on(super::resolve_runbook(&mut Blocking(b), runbook, project))
    }
    pub fn get_runbook(b: &mut dyn Backend, runbook_id: &str) -> Result<Value, BackendError> {
        block_on(super::get_runbook(&mut Blocking(b), runbook_id))
    }
    pub fn get_version(
        b: &mut dyn Backend,
        runbook_id: &str,
        selector: &str,
    ) -> Result<Value, BackendError> {
        block_on(super::get_version(&mut Blocking(b), runbook_id, selector))
    }
    pub fn list_versions(
        b: &mut dyn Backend,
        runbook_id: &str,
    ) -> Result<Vec<Value>, BackendError> {
        block_on(super::list_versions(&mut Blocking(b), runbook_id))
    }
    /// Every item of a paginated collection (`items`, `next_cursor`).
    pub fn walk(b: &mut dyn Backend, path: &str) -> Result<Vec<Value>, BackendError> {
        block_on(crate::catalog::walk(&mut Blocking(b), path))
    }
    pub fn get_draft(b: &mut dyn Backend, runbook_id: &str) -> Result<Draft, BackendError> {
        block_on(super::get_draft(&mut Blocking(b), runbook_id))
    }
    pub fn create_runbook(
        b: &mut dyn Backend,
        project: &str,
        source: &str,
        key: &str,
    ) -> Result<Value, BackendError> {
        block_on(super::create_runbook(
            &mut Blocking(b),
            project,
            source,
            key,
        ))
    }
    pub fn save_draft(
        b: &mut dyn Backend,
        runbook_id: &str,
        source: &str,
        expected: Option<u64>,
        key: &str,
    ) -> Result<Value, BackendError> {
        block_on(super::save_draft(
            &mut Blocking(b),
            runbook_id,
            source,
            expected,
            key,
        ))
    }
    pub fn save_over(
        b: &mut dyn Backend,
        draft: &Draft,
        source: &str,
        key: &str,
    ) -> Result<Value, BackendError> {
        block_on(super::save_over(&mut Blocking(b), draft, source, key))
    }
    pub fn publish(
        b: &mut dyn Backend,
        runbook_id: &str,
        expected: Option<u64>,
        key: &str,
        review_only: bool,
    ) -> Result<(u64, Value), BackendError> {
        block_on(super::publish(
            &mut Blocking(b),
            runbook_id,
            expected,
            key,
            review_only,
        ))
    }
    pub fn probe_publish(b: &mut dyn Backend, runbook_id: &str) -> Result<(), BackendError> {
        block_on(super::probe_publish(&mut Blocking(b), runbook_id))
    }
    pub fn validate(
        b: &mut dyn Backend,
        source: &str,
        project: Option<&str>,
        key: &str,
    ) -> Result<Value, BackendError> {
        block_on(super::validate(&mut Blocking(b), source, project, key))
    }
}

/// Runner identifiers are opaque URL segments. Also safe in the credential
/// handoff shell command, whose arguments use the same alphabet.
pub fn runner_segment(value: &str) -> Result<&str, BackendError> {
    if !value.is_empty()
        && value.len() <= 128
        && !value.starts_with('-')
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
    {
        Ok(value)
    } else {
        Err(BackendError::Usage("invalid runner identifier".into()))
    }
}

/// Refuse secret-bearing fields before a catalog request leaves the client.
pub fn check_runner_metadata(resource: &str, body: &Value) -> Result<(), BackendError> {
    let fields: &[&str] = match resource {
        // The runner's own lists (runner/packages/api/src/resources/catalog.ts).
        // Attached Vertex providers need `project_id`; a rebind needs
        // `confirm_binding`. A Claude on Google Cloud provider also names its
        // Claude workspace (`workspace_id`).
        "providers" => &[
            "name",
            "type",
            "auth",
            "credential_id",
            "endpoint",
            "region",
            "project_id",
            "workspace_id",
            "confirm_binding",
            "models",
            "sharing",
        ],
        "profiles" => &["name", "provider_id", "model", "options", "sharing"],
        // `storage`: `runbook` or `anthropic_vault` (design §6.6).
        "mcp-servers" => &[
            "name",
            "url",
            "transport",
            "credential_id",
            "tool_labels",
            "never_allowed",
            "sharing",
            "storage",
        ],
        // Credential metadata (never a secret): the vault's `credentialInput`
        // (runner/packages/vault/src/credential-metadata.ts), with the
        // Anthropic vault storage fields.
        "credentials" => &[
            "name",
            "type",
            "config",
            "groups",
            "sharing",
            "label",
            "storage",
            "provider_id",
            "vault_name",
            "secret_name",
            "inject_body",
        ],
        "groups" => &[
            "name",
            "concurrency",
            "cost_per_day_usd",
            "cost_per_month_usd",
            "alert_threshold_percent",
            "sandbox",
            "compute_rate",
        ],
        _ => {
            return Err(BackendError::Usage(
                "unknown runner catalog resource".into(),
            ));
        }
    };
    let invalid = || {
        BackendError::Usage("expected public runner configuration fields only. Use `runbook runner credential set` for secrets and `runbook runner group projects` for group assignments".into())
    };
    let data = body.as_object().ok_or_else(invalid)?;
    if data.keys().any(|field| !fields.contains(&field.as_str())) {
        return Err(invalid());
    }
    if resource == "providers"
        && let Some(models) = data.get("models")
    {
        let model_fields = [
            "id",
            "input_usd_per_million",
            "output_usd_per_million",
            "cached_usd_per_million",
            "cache_write_usd_per_million",
        ];
        if !models.as_array().is_some_and(|models| {
            models.iter().all(|model| {
                model.as_object().is_some_and(|model| {
                    model
                        .keys()
                        .all(|field| model_fields.contains(&field.as_str()))
                })
            })
        }) {
            return Err(invalid());
        }
    }
    if let Some(sharing) = data.get("sharing") {
        check_runner_sharing(&sharing["projects"])?;
    }
    if let Some(storage) = data.get("storage")
        && !matches!(storage.as_str(), Some("runbook" | "anthropic_vault"))
    {
        return Err(BackendError::Usage(
            "expected storage to be runbook or anthropic_vault".into(),
        ));
    }
    if resource == "credentials" {
        check_vault_storage_fields(data)?;
    }
    Ok(())
}

/// A Runbook-owned Anthropic vault's name, or a linked vault's (design §6.6):
/// lowercase letters, digits and `-`, as a runbook's `vaults` list names it.
/// `default` is each project's own vault, so a linked vault can't take it.
pub fn check_vault_name(name: &str, linked: bool) -> Result<&str, BackendError> {
    let valid = (1..=40).contains(&name.len())
        && !name.starts_with('-')
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-');
    if !valid {
        return Err(BackendError::Usage(
            "a vault name is 1 to 40 lowercase letters, digits or '-', not starting with '-'"
                .into(),
        ));
    }
    if linked && name == "default" {
        return Err(BackendError::Usage(
            "`default` is reserved for each project's own vault; choose another name for a linked vault"
                .into(),
        ));
    }
    Ok(name)
}

/// The Anthropic vault fields of credential metadata: a provider ID, a vault
/// name and an environment-variable name, each in its own alphabet.
fn check_vault_storage_fields(data: &serde_json::Map<String, Value>) -> Result<(), BackendError> {
    let text = |field: &str| -> Result<Option<&str>, BackendError> {
        match data.get(field) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(value)) => Ok(Some(value)),
            Some(_) => Err(BackendError::Usage(format!(
                "expected {field} to be a string"
            ))),
        }
    };
    if let Some(provider) = text("provider_id")? {
        runner_segment(provider).map_err(|_| BackendError::Usage("invalid provider_id".into()))?;
    }
    if let Some(name) = text("vault_name")? {
        check_vault_name(name, false)
            .map_err(|error| BackendError::Usage(format!("invalid vault_name: {error}")))?;
    }
    if let Some(name) = text("secret_name")?
        && !(name.len() <= 128
            && name
                .bytes()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
            && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'))
    {
        return Err(BackendError::Usage(
            "invalid secret_name: an environment variable name of letters, digits and '_'".into(),
        ));
    }
    if data
        .get("inject_body")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(BackendError::Usage(
            "expected inject_body to be true or false".into(),
        ));
    }
    Ok(())
}

pub fn check_runner_sharing(projects: &Value) -> Result<(), BackendError> {
    if matches!(projects.as_str(), Some("none" | "all")) {
        return Ok(());
    }
    if let Some(projects) = projects.as_array()
        && projects
            .iter()
            .all(|id| id.as_str().is_some_and(|id| runner_segment(id).is_ok()))
    {
        return Ok(());
    }
    Err(BackendError::Usage(
        "expected sharing.projects to be none, all or an array of project IDs".into(),
    ))
}

pub fn check_runner_tool_labels(labels: &Value) -> Result<(), BackendError> {
    if labels.as_object().is_some_and(|labels| {
        labels
            .values()
            .all(|label| matches!(label.as_str(), Some("read" | "write" | "destructive")))
    }) {
        return Ok(());
    }
    Err(BackendError::Usage(
        "expected a tool_labels object with read, write or destructive labels".into(),
    ))
}
