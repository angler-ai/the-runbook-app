//! Previews use the same read routes as the caller. Check the preview again
//! on confirm and pass its precondition through to the atomic write.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use runbook_core::{
    authoring::skill_tag,
    skills::{SkillFile, build_bundle},
};
use runbook_mcp::{
    backend::{AsyncBackend, HttpCall},
    ops,
};
use subjects::{agent_path, latest_skill, segment};

#[derive(Default)]
pub(super) struct Preview {
    pub blocked: Option<String>,
    pub tag: Option<String>,
    pub review_page: Option<String>,
    pub review: Option<Value>,
    pub diff: Option<Value>,
    pub step: Option<Value>,
    pub wire: Option<Value>,
}

fn preview(
    before: impl Into<String>,
    after: impl Into<String>,
    language: &str,
    tag: Option<String>,
) -> Preview {
    Preview {
        blocked: None,
        tag,
        review_page: None,
        review: None,
        wire: None,
        step: None,
        diff: Some(json!({"before":before.into(),"after":after.into(),"language":language})),
    }
}

fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str().ok_or(INVALID)
}

fn files(value: &Value) -> Result<Vec<SkillFile>> {
    let mut files = value["files"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .map(|file| {
            Ok(SkillFile {
                path: field(file, "path")?.into(),
                content: STANDARD
                    .decode(field(file, "content")?)
                    .map_err(|_| INVALID)?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn render_files(value: &Value, files: &[SkillFile]) -> String {
    let mut text = format!("Reference: {}\n", value["reference"]);
    for file in files {
        text.push_str(&format!(
            "\nFile: {} ({} bytes)\n",
            file.path,
            file.content.len()
        ));
        match std::str::from_utf8(&file.content) {
            Ok(body) if !body.contains('\0') => text.push_str(body),
            _ => text.push_str("[binary]"),
        }
        text.push('\n');
    }
    text
}

#[test]
fn plain_skill_reads_redact_credentials_after_decoding() {
    let raw = format!(
        "check the dashboard\npassword: example\nghp_{}",
        "a".repeat(36)
    );
    let content = file_view("SKILL.md", raw.as_bytes());
    assert!(content["text"].as_str().unwrap().contains("dashboard"));
    assert_eq!(
        content["text"],
        "check the dashboard\npassword: example\n[REDACTED:github_token]"
    );
    assert_eq!(file_view("note", b"ok\n")["text"], "ok\n");
}

fn file_view(path: &str, bytes: &[u8]) -> Value {
    let mut view = json!({"path":runbook_core::redact::source(path),"size":bytes.len()});
    if let Ok(text) = std::str::from_utf8(bytes)
        && !text.contains('\0')
    {
        view["text"] = json!(runbook_core::redact::source(text));
    }
    view
}

pub(super) async fn read_skill(
    b: &mut impl AsyncBackend,
    name: &str,
    args: &Value,
) -> Result<String> {
    if name == "get_skill_file" {
        let sr = segment(field(args, "step_run_id")?)?;
        let path = field(args, "path")?;
        let mut request = HttpCall::get(format!("/v1/step-runs/{sr}/skill-files"))
            .query("path", path)
            .for_step(sr);
        if let Some(skill) = args["skill"].as_str() {
            request = request.query("skill", skill);
        }
        let file = b.call(request).await.map_err(|_| MISSING)?.body;
        let bytes = STANDARD
            .decode(field(&file, "content")?)
            .map_err(|_| INVALID)?;
        return Ok(file_view(path, &bytes).to_string());
    }
    let p = segment(field(args, "project")?)?;
    let hash = segment(field(args, "hash")?)?;
    skill_for_model(skill_view(b, p, hash).await?)
}

#[test]
fn skill_metadata_does_not_reveal_the_credential_hidden_in_its_file() {
    let key = format!("ghp_{}", "a".repeat(36));
    let view =
        json!({"description":key,"files":[{"path":"SKILL.md","content":STANDARD.encode(&key)}]});
    let text = skill_for_model(view).unwrap();
    assert!(!text.contains(&key));
    assert_eq!(text.matches("[REDACTED:github_token]").count(), 2);
}

fn skill_for_model(mut view: Value) -> Result<String> {
    // The API repeats SKILL.md front matter outside the encoded files.
    for field in ["description", "name", "reference"] {
        if let Some(Value::String(value)) = view.get_mut(field)
            && let std::borrow::Cow::Owned(clean) = runbook_core::redact::source(value)
        {
            *value = clean;
        }
    }
    view["files"] = Value::Array(
        files(&view)?
            .iter()
            .map(|f| file_view(&f.path, &f.content))
            .collect(),
    );
    Ok(view.to_string())
}

async fn skill_view(b: &mut impl AsyncBackend, p: &str, hash: &str) -> Result<Value> {
    Ok(b.call(
        HttpCall::get(format!("/v1/projects/{p}/skills/{}", segment(hash)?)).query("files", "true"),
    )
    .await
    .map_err(|_| MISSING)?
    .body)
}

fn patch(mut current: Vec<SkillFile>, changes: &Value) -> Result<Vec<SkillFile>> {
    let mut seen = std::collections::HashSet::new();
    for change in changes.as_array().ok_or(INVALID)? {
        let path = field(change, "path")?;
        if !seen.insert(path) || change.as_object().ok_or(INVALID)?.len() != 2 {
            return Err(INVALID);
        }
        let existing = current.iter().position(|f| f.path == path);
        if change["delete"] == true {
            current.remove(existing.ok_or(INVALID)?);
        } else {
            let content = field(change, "text")?.as_bytes().to_owned();
            if let Some(i) = existing {
                current[i].content = content;
            } else {
                current.push(SkillFile {
                    path: path.into(),
                    content,
                });
            }
        }
    }
    if seen.is_empty() {
        return Err(INVALID);
    }
    current.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(current)
}

async fn skill(b: &mut impl AsyncBackend, args: &Value) -> Result<Preview> {
    let p = segment(field(args, "project")?)?;
    let reference = field(args, "reference")?;
    let name = args["name"]
        .as_str()
        .or_else(|| reference.rsplit('/').next())
        .ok_or(INVALID)?;
    let current = latest_skill(b, p, name).await?;
    let hash = current.as_ref().map(|v| field(v, "hash")).transpose()?;
    let (before, old) = if let Some(hash) = hash {
        let view = skill_view(b, p, hash).await?;
        if view["latest"] != true || view["name"] != name {
            return Err(MISSING);
        }
        let old = files(&view)?;
        (render_files(&view, &old), old)
    } else {
        (String::new(), vec![])
    };
    for change in args["files"].as_array().ok_or(INVALID)? {
        let path = field(change, "path")?;
        if let Some(text) = change["text"].as_str() {
            let original = old
                .iter()
                .find(|f| f.path == path)
                .and_then(|f| std::str::from_utf8(&f.content).ok())
                .unwrap_or("");
            if let Some(refusal) = guard(path, original, text) {
                return Ok(refusal);
            }
        }
    }
    let new = patch(old, &args["files"])?;
    if build_bundle(&new, u64::MAX).map_err(|_| INVALID)?.name != name {
        return Err(INVALID);
    }
    let mut result = preview(
        before,
        render_files(args, &new),
        "text",
        Some(skill_tag(hash)),
    );
    let encoded = new
        .iter()
        .map(|f| json!({"path":f.path,"content":STANDARD.encode(&f.content)}))
        .collect::<Vec<_>>();
    result.wire = Some(json!({"project":p,"reference":reference,"files":encoded}));
    Ok(result)
}

#[test]
fn text_patch_preserves_untouched_bytes() {
    assert_eq!(
        file_view("logo", &[255, 0]),
        json!({"path":"logo","size":2})
    );
    assert_eq!(file_view("note", "é".as_bytes())["text"], "é");
    let files = patch(
        vec![SkillFile {
            path: "logo".into(),
            content: vec![255, 0],
        }],
        &json!([{"path":"new","text":"hi"}]),
    )
    .unwrap();
    assert_eq!(files[0].content, [255, 0]);
    assert!(
        patch(
            files,
            &json!([{"path":"new","delete":true},{"path":"new","text":"x"}])
        )
        .is_err()
    );
}

async fn function(b: &mut impl AsyncBackend, args: &Value) -> Result<Preview> {
    let p = segment(field(args, "project")?)?;
    let path = field(args, "path")?;
    let (_, stem, _) = runbook_spec::functions::function_path(path).ok_or(INVALID)?;
    let name = segment(args["name"].as_str().unwrap_or(stem))?;
    let view = b
        .call(HttpCall::get(format!("/v1/projects/{p}/functions/{name}")))
        .await;
    let (before, tag) = match view {
        Ok(view) => (
            format!(
                "{}\n{}",
                view.body["entry"]["reference"].as_str().unwrap_or(name),
                field(&view.body, "source")?
            ),
            Some(view.etag.ok_or(INVALID)?),
        ),
        Err(e) if e.status() == Some(404) => (String::new(), None),
        _ => return Err(MISSING),
    };
    if args["etag"]
        .as_str()
        .is_some_and(|v| Some(v) != tag.as_deref())
    {
        return Err(INVALID);
    }
    if let Some(refusal) = guard(path, &before, field(args, "source")?) {
        return Ok(refusal);
    }
    let language = if path.ends_with(".py") {
        "python"
    } else {
        "typescript"
    };
    Ok(preview(
        before,
        format!("{path}\n{}", field(args, "source")?),
        language,
        tag,
    ))
}

fn pretty(v: &Value) -> Result<String> {
    serde_json::to_string_pretty(v).map_err(|_| INVALID)
}

async fn agent(b: &mut impl AsyncBackend, name: &str, args: &mut Value) -> Result<Preview> {
    if name == "create_runner_agent" {
        if let Some(refusal) = guard(
            "Agent instructions",
            "",
            args["change"]["instructions"].as_str().unwrap_or(""),
        ) {
            return Ok(refusal);
        }
        return Ok(preview("", pretty(&args["change"])?, "json", None));
    }
    let path = agent_path(
        field(args, "install_id")?,
        field(args, "project_id")?,
        field(args, "agent_id")?,
    )?;
    let view = b.call(HttpCall::get(path)).await.map_err(|_| MISSING)?;
    let mut before = view.body;
    let config = before
        .as_object_mut()
        .ok_or(INVALID)?
        .remove("config")
        .ok_or(INVALID)?;
    before
        .as_object_mut()
        .unwrap()
        .extend(config.as_object().ok_or(INVALID)?.clone());
    let mut after = before.clone();
    if name == "update_runner_agent" {
        if let Some(refusal) = guard(
            "Agent instructions",
            before["instructions"].as_str().unwrap_or(""),
            args["change"]["instructions"].as_str().unwrap_or(""),
        ) {
            return Ok(refusal);
        }
        let version = field(&before, "current_version_id")?;
        let change = args["change"].as_object_mut().ok_or(INVALID)?;
        if change
            .get("expected_version_id")
            .is_some_and(|v| v != version)
        {
            return Err(INVALID);
        }
        for (key, value) in change.iter() {
            if key != "expected_version_id" {
                after[key] = value.clone();
            }
        }
        change.insert("expected_version_id".into(), json!(version));
    } else {
        // The legacy pause and archive endpoints lack a version parameter.
        if view.etag.is_none() {
            return Err(INVALID);
        }
        match name {
            "set_runner_agent_profiles" => after["profiles"] = args["profiles"].clone(),
            "pause_runner_agent" => after["status"] = json!("paused"),
            _ => after["status"] = json!("archived"),
        }
    }
    Ok(preview(
        pretty(&before)?,
        pretty(&after)?,
        "json",
        view.etag,
    ))
}

async fn publication(b: &mut impl AsyncBackend, args: &mut Value) -> Result<Preview> {
    let rb = ops::resolve_runbook(b, field(args, "runbook")?, args["project"].as_str())
        .await
        .map_err(|_| MISSING)?;
    let draft = ops::get_draft(b, &rb).await.map_err(|_| MISSING)?;
    let revision = args["revision"].as_u64().ok_or(INVALID)?;
    ops::expect_revision(&draft, Some(revision)).map_err(|_| INVALID)?;
    args["runbook"] = json!(rb);
    let published = match ops::get_version(b, &rb, "latest").await {
        Ok(v) => field(&v, "source")?.to_owned(),
        Err(e) if e.status() == Some(404) => String::new(),
        _ => return Err(MISSING),
    };
    // The browser review additionally renders all function artifacts,
    // environment pins, bindings, warnings and classification. Never offer
    // a partial confirmation for a change involving any of those.
    if [&draft.source, &published].into_iter().any(|source| {
        !source.is_empty()
            && !runbook_spec::parse(source).is_ok_and(|s| s.function_feature_path().is_none())
    }) || args["review_only"] == true
    {
        return Ok(Preview {
            review_page: Some(rb),
            ..Default::default()
        });
    }
    let validation = ops::validate(b, &draft.source, args["project"].as_str(), &uuid()?)
        .await
        .map_err(|_| INVALID)?;
    if validation["diagnostics"]
        .as_array()
        .is_none_or(|d| !d.is_empty())
    {
        return Ok(Preview {
            review_page: Some(rb),
            ..Default::default()
        });
    }
    let mut preview = preview(published, draft.source, "yaml", Some(draft.etag));
    preview.review = Some(
        json!({"classification":"No functions","warnings":validation["warnings"],"diagnostics":validation["diagnostics"]}),
    );
    Ok(preview)
}

pub(super) async fn prepare(
    b: &mut impl AsyncBackend,
    name: &str,
    args: &mut Value,
) -> Result<Preview> {
    match name {
        "publish_runbook" => publication(b, args).await,
        "push_function" => function(b, args).await,
        "push_skill" => skill(b, args).await,
        "create_runner_agent"
        | "update_runner_agent"
        | "set_runner_agent_profiles"
        | "pause_runner_agent"
        | "delete_runner_agent" => agent(b, name, args).await,
        "save_runbook_draft" => {
            let expected = args["expected_revision"].as_u64().ok_or(INVALID)?;
            let before = if expected == 0 {
                String::new()
            } else {
                let rb = ops::resolve_runbook(b, field(args, "runbook")?, args["project"].as_str())
                    .await
                    .map_err(|_| MISSING)?;
                let draft = ops::get_draft(b, &rb).await.map_err(|_| MISSING)?;
                ops::expect_revision(&draft, Some(expected)).map_err(|_| INVALID)?;
                draft.source
            };
            let source = field(args, "source")?;
            if let Some(refusal) = guard("Runbook draft YAML", &before, source) {
                return Ok(refusal);
            }
            Ok(preview(before, source, "yaml", None))
        }
        _ => Ok(Preview::default()),
    }
}

pub(super) fn approval(action: &Value, args: &Value, text: &str) -> Option<Value> {
    let control: Value = serde_json::from_str(text.lines().next()?).ok()?;
    let id = control["proposal_id"].as_str()?;
    let fields = if action["tool"] == "publish_runbook" {
        json!({"approval":"publish","id":id,"project_id":control.get("project_id").or_else(||action.get("project_id"))?})
    } else {
        json!({"approval":"runner","id":id,"runner_id":args["install_id"].as_str()?,"project_id":args["project_id"]})
    };
    tools::card("show_approval", &fields)
}

#[test]
fn only_the_control_record_can_request_an_approval_card() {
    let action = json!({"tool":"publish_runbook","project_id":"prj_ops"});
    let fields = json!({"approval":"publish","id":"pp_1","project_id":"prj_ops"});
    assert_eq!(
        approval(&action, &Value::Null, r#"{"proposal_id":"pp_1"}"#),
        tools::card("show_approval", &fields)
    );
    assert!(approval(&action, &Value::Null, "{}\n{\"proposal_id\":\"pp_1\"}").is_none());
}

fn guard(file: &str, before: &str, after: &str) -> Option<Preview> {
    runbook_core::redact::introduces_marker(before,after).then(||Preview {
        blocked:Some(format!("No change proposed for {}. You cannot rewrite a hidden value. Ask the person to edit it in the editor.",json!(file))),
        ..Default::default()
    })
}

#[test]
fn skill_guard_compares_each_file_and_keeps_literal_markers() {
    let clean = "token = os.environ.get(\"API_TOKEN\")";
    assert!(guard("function.py", clean, &format!("{clean}\n# change")).is_none());
    let hidden = "[REDACTED:token]";
    let denied = guard("SKILL.md", clean, hidden).unwrap().blocked.unwrap();
    assert!(denied.contains("SKILL.md") && denied.contains("editor"));
    assert!(guard("example", hidden, hidden).is_none());
}
