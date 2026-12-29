//! Filter before MCP renders its text, including nested data in proposals.
//! Do not modify the ordinary API or the source used for an edit preview.
use serde_json::Value;
#[test]
fn removes_environment_data_and_credentials_even_in_lists_and_proposals() {
    let mut v = serde_json::json!({"items":[{"name":"dev","change":{"env":{"KEY":"sensitive"},"setup":"sensitive","credential_env":{"KEY":"ref"},"endpoint":"https://example.test/sensitive","password":"sensitive","token":"sensitive","apiKey":"sensitive","client_secret":"sensitive","logs":["password=sensitive"]}}]});
    Read::for_tool("get_runner_proposal", &Value::Null).redact(&mut v);
    assert_eq!(v["items"][0]["name"], "dev");
    assert!(!v.to_string().contains("sensitive"));
    assert!(v["items"][0]["change"].get("credential_env").is_none());
}

#[derive(Clone, Copy)]
pub(super) enum Read {
    Source,
    Data,
    Configuration,
    RerunForm,
}
impl Read {
    pub(super) fn for_tool(name: &str, args: &Value) -> Self {
        match name {
            // Research fetch serves either editable YAML or run/memory data.
            "fetch"
                if args["id"]
                    .as_str()
                    .is_some_and(|id| id.trim().starts_with("rb_")) =>
            {
                Self::Source
            }
            "get_rerun_form" => Self::RerunForm,
            "get_runbook"
            | "get_runbook_source"
            | "list_runbooks"
            | "get_runbook_version"
            | "list_runbook_versions"
            | "diff_runbook_versions"
            | "validate_runbook"
            | "get_run_form"
            | "get_publish_proposal"
            | "get_git_proposal"
            | "get_git_review_item"
            | "get_function"
            | "list_functions"
            | "list_function_versions"
            | "get_runner_agent"
            | "list_runner_agents"
            | "list_runner_agent_versions"
            | "get_skill"
            | "get_skill_file"
            | "list_skills"
            | "read_doc"
            | "search_docs" => Self::Source,
            name if name.contains("_runner_")
                || name.starts_with("runner_")
                || name.contains("webhook")
                || name.contains("credential") =>
            {
                Self::Configuration
            }
            _ => Self::Data,
        }
    }

    pub(super) fn redact(self, value: &mut Value) {
        match value {
            Value::Array(items) => items.iter_mut().for_each(|v| self.redact(v)),
            Value::Object(fields) if matches!(self, Self::RerunForm) => {
                // Only the inputs are copied from the previous execution.
                for (key, field) in fields {
                    if key == "inputs" {
                        Self::Data.redact(field);
                    } else {
                        Self::Source.redact(field);
                    }
                }
            }
            Value::Object(fields) => {
                if matches!(self, Self::Configuration) {
                    fields.retain(|key, _| {
                        !matches!(
                            key.to_ascii_lowercase().as_str(),
                            "env"
                                | "credential_env"
                                | "setup"
                                | "endpoint"
                                | "authorization"
                                | "cookie"
                                | "set-cookie"
                                | "password"
                                | "secret"
                                | "token"
                                | "api_key"
                                | "apikey"
                                | "x-api-key"
                                | "client_secret"
                                | "access_token"
                                | "refresh_token"
                                | "private_key"
                                | "signing_secret"
                        )
                    });
                }
                fields.values_mut().for_each(|v| self.redact(v));
            }
            Value::String(text) => {
                if matches!(self, Self::Source) {
                    if let std::borrow::Cow::Owned(clean) = runbook_core::redact::source(text) {
                        *text = clean;
                    }
                    return;
                }
                let newline = text.ends_with('\n');
                *text = runbook_core::redact::redact_lines(vec![std::mem::take(text)]).join("\n");
                if newline {
                    text.push('\n');
                }
            }
            _ => {}
        }
    }
}

#[test]
fn editable_source_and_schema_keys_survive_reads() {
    let yaml = "token: ${{ inputs.token }}\r\napi_token: {type: string, required: true}\r\nenv: staging\r\n";
    for (name, source) in [
        ("get_runbook_source", yaml),
        ("fetch", yaml),
        ("get_function", "token = os.environ.get(\"API_TOKEN\")\n"),
        ("read_doc", "password: example\n"),
    ] {
        let mut value = serde_json::json!({"source":source,"input_schema":{"properties":{"env":{},"token":{}}}});
        let before = value.clone();
        Read::for_tool(name, &serde_json::json!({"id":" rb_example"})).redact(&mut value);
        assert_eq!(value, before, "{name}");
    }
}

#[test]
fn run_data_keeps_keys_and_redacts_log_values() {
    let mut value = serde_json::json!({"inputs":{"env":"staging","token":"public"},"logs":["password=example"]});
    Read::for_tool("get_execution", &Value::Null).redact(&mut value);
    assert_eq!(value["inputs"]["env"], "staging");
    assert_eq!(value["inputs"]["token"], "public");
    assert!(!value.to_string().contains("example"));
}

#[test]
fn rerun_schema_is_source_but_previous_inputs_are_run_data() {
    let mut value = serde_json::json!({"schema":{"token":"password: example"},"inputs":{"token":"password=example","env":"staging"}});
    Read::for_tool("get_rerun_form", &Value::Null).redact(&mut value);
    assert_eq!(value["schema"]["token"], "password: example");
    assert_eq!(value["inputs"]["env"], "staging");
    assert!(
        !value["inputs"]["token"]
            .as_str()
            .unwrap()
            .contains("example")
    );
}
