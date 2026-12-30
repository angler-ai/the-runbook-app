//! LANG9b: what a webhook trigger's call starts. The payload is reduced to
//! the fields its schema declares (others are ignored), checked against the
//! schema, then `when` decides whether to start, `inputs` maps it to the
//! runbook's inputs and `dedupe` names the call for duplicate suppression.
use crate::EngineError;
use runbook_model::{Data, FieldError};
use runbook_spec::{DataSchema, DataType, ir::WebhookTrigger};
use serde_json::{Map, Value};

/// The most a trigger's expressions may cost together.
const BUDGET: u64 = 100_000;

#[derive(Clone, Debug, PartialEq)]
pub enum WebhookOutcome {
    /// Start a run with these inputs; `dedupe` keys duplicate suppression.
    Start {
        inputs: Data,
        dedupe: Option<String>,
    },
    /// `when` was false: nothing starts.
    Skipped,
}

#[derive(Clone, Debug, PartialEq)]
pub enum WebhookError {
    /// The payload doesn't match the declared schema (422).
    InvalidPayload(Vec<FieldError>),
    /// An expression failed to evaluate (422).
    Evaluation(EngineError),
}

/// Keep only what `schema` declares, at every object level.
fn declared(schema: &DataSchema, value: &Value) -> Value {
    match (&schema.kind, value) {
        (DataType::Object { properties }, Value::Object(map)) => Value::Object(
            map.iter()
                .filter_map(|(k, v)| properties.get(k).map(|s| (k.clone(), declared(s, v))))
                .collect::<Map<_, _>>(),
        ),
        (DataType::List { items }, Value::Array(list)) => {
            Value::Array(list.iter().map(|v| declared(items, v)).collect())
        }
        _ => value.clone(),
    }
}

pub fn webhook_start(
    trigger: &WebhookTrigger,
    payload: &Value,
    now_ms: i64,
) -> Result<WebhookOutcome, WebhookError> {
    let payload = match &trigger.payload {
        Some(schema) => {
            let reduced = declared(schema, payload);
            let errors = runbook_spec::validate_data(schema, &reduced);
            if !errors.is_empty() {
                return Err(WebhookError::InvalidPayload(
                    errors
                        .into_iter()
                        .map(|d| FieldError {
                            // Data paths are `name`, `a.b` or `[0]`.
                            path: if d.path.is_empty() || d.path.starts_with('[') {
                                format!("payload{}", d.path)
                            } else {
                                format!("payload.{}", d.path)
                            },
                            code: d.code,
                            message: d.message.unwrap_or_default(),
                        })
                        .collect(),
                ));
            }
            Some(reduced)
        }
        None => None,
    };
    let evaluation = |e: EngineError| WebhookError::Evaluation(e);
    let env = runbook_spec::trigger_env(trigger.payload.as_ref(), "")
        .map_err(|_| evaluation(EngineError::new("trigger.invalid_definition")))?;
    let bindings = crate::data::trigger_bindings(&env, "payload", payload.as_ref(), now_ms)
        .map_err(evaluation)?;
    let mut session =
        runbook_expr::EvalSession::new(BUDGET).map_err(|e| evaluation(EngineError::new(e.code)))?;
    // Reading a field the call left out is "missing" rather than an error:
    // `when` is then false, `dedupe` unset, and an input keeps its default.
    let mut render = |source: &str| -> Result<Option<Value>, WebhookError> {
        let template = runbook_expr::check_template(source, &env)
            .map_err(|e| evaluation(EngineError::new(e.code)))?;
        match runbook_expr::render_template(&template, &bindings, &mut session) {
            Ok(v) => Ok(Some(v.value).filter(|v| !v.is_null())),
            Err(e) => {
                let error = crate::data::trigger_eval_error(e);
                if error.code() == "expression.missing_value" {
                    Ok(None)
                } else {
                    Err(evaluation(error))
                }
            }
        }
    };
    if let Some(when) = &trigger.when
        && render(when)? != Some(Value::Bool(true))
    {
        return Ok(WebhookOutcome::Skipped);
    }
    let dedupe = match &trigger.dedupe {
        Some(source) => render(source)?.map(|value| match value {
            Value::String(text) => text,
            other => other.to_string(),
        }),
        None => None,
    };
    let mut inputs = Data::new();
    for (name, value) in &trigger.inputs {
        let value = match value.as_str() {
            Some(source) if source.contains("${{") => render(source)?,
            _ => Some(value.clone()),
        };
        if let Some(value) = value {
            inputs.insert(name.clone(), value);
        }
    }
    Ok(WebhookOutcome::Start { inputs, dedupe })
}

use runbook_spec::ir::{SlackEnvironments, SlackTrigger};
#[derive(Default, serde::Serialize)]
pub struct SlackMessage {
    pub text: String,
    pub user: String,
    pub user_name: String,
    pub link: String,
    pub channel: String,
    pub channel_kind: String,
    pub thread_ts: String,
    pub ts: String,
    pub mentioned: bool,
    pub conversation: String,
}

fn environments(trigger: &SlackTrigger) -> Result<&SlackEnvironments, EngineError> {
    trigger
        .environments()
        .ok_or_else(|| EngineError::new("trigger.invalid_definition"))
}

fn renderer<'a>(
    env: &'a runbook_expr::TypeEnv,
    name: &str,
    data: &Value,
    now_ms: i64,
) -> Result<impl FnMut(&str) -> Result<Value, EngineError> + 'a, EngineError> {
    let bindings = crate::data::trigger_bindings(env, name, Some(data), now_ms)?;
    let mut session =
        runbook_expr::EvalSession::new(BUDGET).map_err(|e| EngineError::new(e.code))?;
    Ok(move |source: &str| {
        let template =
            runbook_expr::check_template(source, env).map_err(|e| EngineError::new(e.code))?;
        runbook_expr::render_template(&template, &bindings, &mut session)
            .map(|v| v.value)
            .map_err(crate::data::trigger_eval_error)
    })
}

pub fn slack_start(
    trigger: &SlackTrigger,
    message: &SlackMessage,
    now_ms: i64,
) -> Result<Data, WebhookError> {
    let inputs = || {
        let mut render = renderer(
            &environments(trigger)?.message,
            "message",
            &serde_json::json!(message),
            now_ms,
        )?;
        trigger
            .inputs
            .iter()
            .map(|(k, v)| {
                let value = match v.as_str() {
                    Some(s) if s.contains("${{") => render(s)?,
                    _ => v.clone(),
                };
                Ok((k.clone(), value))
            })
            .collect::<Result<Data, EngineError>>()
    };
    inputs().map_err(WebhookError::Evaluation)
}

pub fn slack_reply(trigger: &SlackTrigger, outputs: &Data) -> Result<Option<String>, EngineError> {
    let mut render = renderer(
        &environments(trigger)?.outputs,
        "outputs",
        &serde_json::json!(outputs),
        0,
    )?;
    match render(&trigger.reply) {
        Err(e) if e.code() == "expression.missing_value" => Ok(None),
        Err(e) => Err(e),
        Ok(Value::String(s)) => Ok((!s.trim().is_empty()).then_some(s)),
        _ => Err(EngineError::new("expression.type_error")),
    }
}

pub fn slack_working(trigger: &SlackTrigger, steps: &Data) -> Result<bool, EngineError> {
    let Some(source) = &trigger.working else {
        return Ok(false);
    };
    let mut render = renderer(
        &environments(trigger)?.steps,
        "steps",
        &serde_json::json!(steps),
        0,
    )?;
    match render(source) {
        Ok(Value::Bool(b)) => Ok(b),
        Ok(_) => Err(EngineError::new("expression.type_error")),
        Err(e) if e.code() == "expression.missing_value" => Ok(false),
        Err(e) => Err(e),
    }
}
