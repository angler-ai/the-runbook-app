use crate::problem_response;
use runbook_model::assistant_api::*;
use serde_json::{Map, Value, json};

pub fn register(paths: &mut Map<String, Value>, schemas: &mut Map<String, Value>) {
    // Preserve the runner constraint in generated clients as well as at admission.
    for name in ["AssistantSubject", "AssistantMessageSubject"] {
        let mut local = schemas[name].clone();
        let mut agent = local.clone();
        local["properties"]["kind"] =
            json!({"enum":["runbook","function","skill"],"type":"string"});
        local["properties"]["runner_id"] = json!(false);
        agent["properties"]["kind"] = json!({"const":"agent","type":"string"});
        agent["required"]
            .as_array_mut()
            .unwrap()
            .push(json!("runner_id"));
        schemas[name] = json!({"oneOf":[local,agent]});
    }

    schemas["Problem"]["properties"]["budget"] = json!({"type":"string","description":"With assistant.budget_reached: the limit that was reached, such as assistant:day, assistant:month or assistant_user:day."});

    for (route, desc) in ROUTES.iter().zip(DESCRIPTIONS) {
        let method = route.method.to_lowercase();
        let stream = route.response == Some("AssistantEvent");
        let session = stream || route.path.ends_with("/stop");
        let mut params = route
            .path
            .split('/')
            .filter_map(|s| s.strip_prefix('{')?.strip_suffix('}'))
            .map(|name| json!({"name":name,"in":"path","required":true,"schema":{"type":"string"}}))
            .collect::<Vec<_>>();
        if method == "put" {
            params.push(
                json!({"name":"If-Match","in":"header","required":true,"schema":{"type":"string"}}),
            );
        }
        if route.path.ends_with("/usage") {
            for name in ["from", "to"] {
                params.push(json!({"name":name,"in":"query","required":true,"schema":{"type":"string","format":"date"}}));
            }
        }
        let summary = route.path == SUMMARIES;
        if summary && method == "get" {
            // The subject of a POST, flattened.
            let mut query = |name: &str, required: bool, schema: Value| {
                params.push(json!({"name":name,"in":"query","required":required,"schema":schema}))
            };
            query(
                "kind",
                true,
                json!({"$ref":"#/components/schemas/SummaryKind"}),
            );
            for name in ["id", "project_id"] {
                query(name, false, json!({"type":"string"}));
            }
            for name in ["from", "to"] {
                query(name, false, json!({"type":"string","format":"date"}));
            }
            query("tz", false, json!({"type":"string"}));
            for name in runbook_model::analytics_api::FILTERS {
                query(
                    name,
                    false,
                    json!({"type":"array","items":{"type":"string"}}),
                );
            }
        }
        let content = |name: &str| json!({"application/json":{"schema":{"$ref":format!("#/components/schemas/{name}")}}});
        let mut success = json!({"description":desc});
        if let Some(res) = route.response {
            success["content"] = if stream {
                json!({"text/event-stream":{"schema":{"type":"string"},"x-event-schema":{"$ref":"#/components/schemas/AssistantEvent"}}})
            } else {
                content(res)
            };
        }
        if route.path.ends_with("/assistant") {
            success["headers"] = json!({"ETag":{"schema":{"type":"string"}}});
        }
        let missing: &[&str] = if route.path.ends_with("/messages") {
            &["resource.not_found", "assistant.subject_not_found"]
        } else if summary && method == "get" {
            &["resource.not_found", "summaries.not_found"]
        } else {
            &["resource.not_found"]
        };
        let mut op = json!({"operationId":format!("{method}{}",route.path.replace(['{','}'],"").replace('/',"_")),"x-implementation":"implemented","description":desc,"parameters":params,"security":[{"cookieAuth":[]}],"x-required-scopes":[if method=="put"{"project:admin"}else if method=="delete" || (method=="post" && !session && !summary) {"executions:act"}else{"executions:read"}],
 "responses":{route.status.to_string():success,
 "401":problem_response("Sign in required",&["auth.required","auth.invalid_credential"]),
 "403":problem_response("Forbidden",&["auth.forbidden"]),
 "404":problem_response("Unavailable",missing),
 "409":problem_response("Busy or profile changed",&["assistant.busy","assistant.profile_changed"]),
 "412":problem_response("Settings changed",&["request.precondition_failed"]),
 "422":problem_response("Invalid input",&["request.invalid","assistant.profile_unavailable"]),
 "503":problem_response("Unavailable",&["storage.unavailable"]) }});
        if summary {
            let responses = op["responses"].as_object_mut().unwrap();
            responses.remove("412");
            responses.insert(
                "409".into(),
                problem_response("Summaries are off", &["summaries.disabled"]),
            );
            if method == "post" {
                responses.insert(
                    "429".into(),
                    problem_response(
                        "Busy or over the spending limit",
                        &["summaries.busy", "assistant.budget_reached"],
                    ),
                );
                responses.insert(
                    "502".into(),
                    problem_response(
                        "The model could not write a summary",
                        &["assistant.model_failed", "assistant.length"],
                    ),
                );
                responses.insert(
                    "503".into(),
                    problem_response(
                        "Unavailable",
                        &["storage.unavailable", "assistant.model_unavailable"],
                    ),
                );
            }
        }
        if !session {
            op["security"]
                .as_array_mut()
                .unwrap()
                .push(json!({"bearerAuth":[]}));
        }
        if let Some(req) = route.request {
            op["requestBody"] = json!({"required":true,"content":content(req)});
        }
        paths.entry(route.path).or_insert(json!({}))[method] = op;
    }
}
