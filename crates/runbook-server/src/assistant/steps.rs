use super::*;
use runbook_api::mcp::human;

pub const TOOL: &str = "complete_step";

pub fn definition() -> Value {
    json!({"type":"function","name":TOOL,"description":"Propose reporting a ready human task as the signed-in person. Read get_step first. For success supply every required output, all completed checklist titles in order and a verdict only for a check. Never decide approvals or invent work.",
        "inputSchema":{"type":"object","additionalProperties":false,"required":["execution_id","step_run_id","status"],
            "properties":{"execution_id":{"type":"string"},"step_run_id":{"type":"string"},"status":{"type":"string","enum":["succeeded","failed"]},
            "summary":{"type":"string"},"outputs":{"type":"object","additionalProperties":true},
            "checklist":{"type":"array","items":{"type":"string"}},"verdict":{"type":"string","enum":["pass","warn","fail"]},
            "evidence":{"type":"array","items":{"type":"string","description":"HTTP or HTTPS evidence link"}}}}})
}

fn input(args: &Value) -> Result<human::Input> {
    serde_json::from_value(args.clone()).map_err(|_| INVALID)
}

pub async fn prepare(
    router: &Router<PostgresBackends>,
    session: &ResolvedSession,
    args: &Value,
) -> Result<edits::Preview> {
    let sr = serde_json::from_value(args["step_run_id"].clone()).map_err(|_| INVALID)?;
    let details = human::inspect(router, session, &sr, Some(&input(args)?))
        .await
        .map_err(|code| Error(422, code))?;
    Ok(edits::Preview {
        tag: Some(details["revision"].to_string()),
        step: Some(details),
        ..Default::default()
    })
}

pub fn describe(card: &mut Value, details: &Value, input: &Value) {
    let execution = details["execution_id"].as_str().unwrap();
    let title = details["step"].as_str().unwrap_or_default();
    let status = input["status"].as_str().unwrap();
    card["title"] = json!(format!("Report step · {title}"));
    card["summary"] = json!(format!("Record this step as {status} on run {execution}."));
    card["project_id"] = details["project_id"].clone();
    card["href"] = json!(format!("/x/{execution}"));
    card["destructive"] = details["destructive"].clone();
    let mut fields = vec![];
    let mut add = |label: &str, value: &Value| {
        fields.push(json!({"label":label,"value":value.as_str().map(str::to_owned).unwrap_or_else(||value.to_string())}));
    };
    add("Run", &details["execution_id"]);
    add("Step", &details["path"]);
    add("Step run", &input["step_run_id"]);
    add("Status", &input["status"]);
    if details["check"] == true {
        add(
            "Check verdict",
            input.get("verdict").unwrap_or(&json!("None")),
        );
    }
    if let Some(summary) = input.get("summary") {
        add("Summary", summary);
    }
    if let Some(outputs) = input["outputs"].as_object() {
        for (key, value) in outputs {
            // Show exact JSON types, including quotes around string values.
            add(&format!("Output · {key}"), &json!(value.to_string()));
        }
    }
    for (key, label) in [("checklist", "Completed"), ("evidence", "Evidence")] {
        for value in input[key].as_array().into_iter().flatten() {
            add(label, value);
        }
    }
    card["fields"] = Value::Array(fields);
}

#[test]
fn card_shows_typed_values_and_each_completed_item() {
    let details = json!({"execution_id":"run","path":"record","step":"Record","check":true,"destructive":true});
    let input = json!({"status":"succeeded","outputs":{"latency":22,"label":"22"},"checklist":["A","B"],"verdict":"warn"});
    let mut card = json!({});
    describe(&mut card, &details, &input);
    assert_eq!(card["destructive"], true);
    let fields = card["fields"].as_array().unwrap();
    for (label, value) in [
        ("Check verdict", "warn"),
        ("Output · latency", "22"),
        ("Output · label", "\"22\""),
        ("Completed", "A"),
        ("Completed", "B"),
    ] {
        assert!(
            fields
                .iter()
                .any(|field| field["label"] == label && field["value"] == value)
        );
    }
}

pub async fn complete(
    router: &Router<PostgresBackends>,
    session: ResolvedSession,
    args: &Value,
    action: Option<&str>,
    baseline: Option<&str>,
) -> Result<(bool, String)> {
    let revision = baseline.and_then(|v| v.parse().ok()).ok_or(INVALID)?;
    let result = human::complete(
        router,
        session,
        input(args)?,
        action.ok_or(DENIED)?,
        revision,
    )
    .await;
    Ok(match result {
        Ok(()) => (
            true,
            format!("Step report recorded with status {}.", args["status"]),
        ),
        Err(e) => (
            false,
            format!(
                "Could not confirm the report ({}). Check the run page before retrying.",
                e.code().unwrap_or("unavailable")
            ),
        ),
    })
}

#[test]
fn no_claims_or_overrides_in_reports() {
    let schema = definition();
    assert_eq!(schema["inputSchema"]["additionalProperties"], false);
    let mut args = json!({"execution_id":"exe_01ARZ3NDEKTSV4RRFFQ69G5FAV","step_run_id":"sr_01ARZ3NDEKTSV4RRFFQ69G5FAV","status":"failed"});
    assert!(input(&args).is_ok());
    for key in ["claim", "actor", "destructive", "take_over", "session_id"] {
        args[key] = json!(true);
        assert!(input(&args).is_err());
        args.as_object_mut().unwrap().remove(key);
    }
}
