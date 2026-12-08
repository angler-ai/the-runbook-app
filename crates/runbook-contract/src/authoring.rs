use super::*;
pub(super) fn register(paths: &mut Map<String, Value>) {
    for route in AUTHORING_ROUTES {
        let method = route.method.to_ascii_lowercase();
        let mut op = paths
            .get(route.path)
            .and_then(|p| p.get(&method))
            .cloned()
            .unwrap_or_else(|| json!({"parameters":[],"responses":{}}));
        op["x-implementation"] = json!("implemented");
        op["summary"] = json!("Public authoring and catalog operation");
        op["description"] = json!(
            "Current PAT/service authorization intersects project role, scope and project allow-list. Mutating POST replay lasts 24h and includes If-Match; authorization precedes replay and replay precedes stale preconditions. Compilation and immutable blobs precede a short atomic catalog/replay transaction. Execution credentials cannot use authoring routes. Draft save accepts invalid YAML and returns diagnostics; publication requires validity and the fixed slug. Source size overflow returns 413 spec.source_limit. No UI-only handlers."
        );
        op["operationId"] = json!(format!(
            "{}_{}",
            method,
            route
                .path
                .trim_start_matches('/')
                .replace(['/', '{', '}'], "_")
        ));
        op["security"] = json!([{"bearerAuth":[]}]);
        let scope = if route.path.contains("/skills") {
            if route.method == "GET" {
                "skills:read"
            } else {
                "skills:write"
            }
        } else if route.method == "GET" {
            "runbooks:read"
        } else if route.path.ends_with("/versions") {
            "runbooks:publish"
        } else {
            "runbooks:write"
        };
        let detach = route.path == "/v1/runbooks/{rb}/detach";
        if detach {
            op["description"] = json!(
                "Detach a Git-managed runbook for local editing. Requires runbooks:publish. Idempotency-Key is optional. Supply it to replay the response to a successful detach."
            );
        }
        op["x-required-scopes"] = json!([if detach { "runbooks:publish" } else { scope }]);
        let mut parameters:Vec<Value>=route.path.split('/').filter_map(|p|p.strip_prefix('{').and_then(|p|p.strip_suffix('}')).map(|name|json!({"name":name,"in":"path","required":true,"schema":{"type":"string"}}))).collect();
        if route.method == "POST" && route.path != "/v1/validate" {
            parameters.push(json!({"name":"Idempotency-Key","in":"header","required":!detach,"schema":{"type":"string","minLength":1,"maxLength":256}}));
        }
        if route.method == "PATCH" || route.method == "POST" && route.path.ends_with("/versions") {
            parameters.push(json!({"name":"If-Match","in":"header","required":true,"schema":{"type":"string","pattern":"^\"[^\",]+\"$"},"description":"Exact strong ETag selecting the expected draft revision. Missing 428; wildcard/weak/mismatched/stale 412. A prior successful POST replays before this precondition."}));
        }
        if route
            .response
            .is_some_and(|v| v.starts_with("DirectoryPage"))
        {
            parameters.extend([json!({"name":"limit","in":"query","schema":{"type":"integer","minimum":1,"maximum":100,"default":100}}),json!({"name":"cursor","in":"query","schema":{"type":"string"},"description":"Opaque scope/filter-bound cursor; mismatches return 400 request.invalid_cursor."})]);
        }
        if route.method == "GET" && route.path == "/v1/projects/{p}/runbooks" {
            parameters.extend([json!({"name":"q","in":"query","schema":{"type":"string"},"description":"UI-1: case-insensitive substring over title, slug, description and tags; each field is matched within its first 2,000 characters (UI-1b). Empty means absent. Bound into the cursor. A filtered page may be shorter than limit, even empty, while next_cursor is set (the Workers edition bounds the work per request): follow next_cursor until it is null; a short page is not the end of the list."}),json!({"name":"tag","in":"query","schema":{"type":"string"},"description":"UI-1: comma-separated tags the runbook must all carry (exact match after trimming). Write a comma inside a tag as \\, and a backslash as \\\\. Empty means absent. Bound into the cursor."})]);
        }
        if route.method == "GET" && route.path == "/v1/projects/{p}/runbooks/{slug}" {
            op["description"] = json!(
                "UI-1c: the project's runbook whose slug is exactly {slug} (case-sensitive; the project by ID or slug), as GET /v1/runbooks/{rb} answers it: the same view, with last_run and active_runs only when the credential also holds executions:read on the project. 404 resource.not_found when no runbook of the project has that slug. Requires runbooks:read."
            );
            if let Some(slug) = parameters.iter_mut().find(|p| p["name"] == "slug") {
                slug["description"] = json!("The runbook's slug (metadata.id), not its rb_ ID.");
            }
        }
        if route.method == "GET" && route.path.ends_with("/versions") {
            parameters.extend([json!({"name":"preview","in":"query","schema":{"type":"boolean","default":false}}),json!({"name":"branch","in":"query","schema":{"type":"string"},"description":"Only with preview=true; never changes latest published."})]);
        }
        if route.method == "GET" && route.path == "/v1/runbooks/{rb}/versions/{version}" {
            parameters.push(json!({"name":"dependencies","in":"query","schema":{"type":"boolean","default":false},"description":"true adds the version's pinned function and skill dependencies (mirror pull). An unresolvable function pin is 422 function.pin_unresolvable."}));
        }
        if route.method == "GET" && route.path == "/v1/projects/{p}/skills/{hash}" {
            parameters.push(json!({"name":"files","in":"query","schema":{"type":"boolean","default":false},"description":"true adds each file's base64 `content` (CLI1 `runbook skill pull`). Any value other than true or false is 400 request.invalid_query."}));
        }
        if route.path == "/v1/validate" {
            op["description"] = json!(
                "Never saves; no Idempotency-Key required. Optional project ID/slug resolves project pins and declarations and requires runbooks:read. Without project, a current runbooks:write or runbooks:read credential compiles with empty project context, so project references yield diagnostics. Source size overflow returns 413 spec.source_limit."
            );
            op["x-context-scopes"] = json!({"with_project":["runbooks:read"],"without_project_any_of":["runbooks:read","runbooks:write"]});
        }
        op["parameters"] = json!(parameters);
        for status in [
            "400", "401", "403", "404", "405", "409", "412", "413", "415", "422", "428", "503",
            "default",
        ] {
            if op["responses"].get(status).is_none() {
                op["responses"][status] =
                    problem_response("Stable problem details and X-Request-ID.", &[]);
            }
        }
        op["responses"]["403"]["x-error-codes"] = json!([
            "auth.scope_missing",
            "auth.forbidden",
            "tokens.project_not_covered"
        ]);
        // CF12b review round 1: more than 200 files, or a reference past
        // 64 KiB (`field_caps`).
        if route.method == "POST" && route.path == "/v1/projects/{p}/skills" {
            op["responses"]["422"]["x-error-codes"] = json!(["request.value_too_large"]);
        }
        if route.method == "GET" && route.path == "/v1/runbooks/{rb}/versions/{version}" {
            op["responses"]["422"]["x-error-codes"] = json!(["function.pin_unresolvable"]);
        }
        op["responses"][route.status.to_string()] = json!({"description":"Typed public response","content":{"application/json":{"schema":{"$ref":format!("#/components/schemas/{}",route.response.unwrap())}}},"headers":{"X-Request-ID":{"schema":{"type":"string"}},"X-RateLimit-Limit":{"schema":{"type":"string"}}}});
        if route.path.ends_with("/draft")
            || route.method == "POST" && route.path.ends_with("/runbooks")
        {
            op["responses"][route.status.to_string()]["headers"]["ETag"] = json!({"schema":{"type":"string"},"description":"Strong opaque draft revision ETag"});
        }
        if let Some(request) = route.request {
            op["requestBody"] = json!({"required":true,"content":{"application/json":{"schema":{"$ref":format!("#/components/schemas/{request}")}}}});
        }
        paths.entry(route.path).or_insert_with(|| json!({}))[method] = op;
    }
}

pub(super) fn register_functions(paths: &mut Map<String, Value>) {
    for route in FUNCTION_ROUTES {
        let method = route.method.to_ascii_lowercase();
        let mut parameters: Vec<_> = route
            .path
            .split('/')
            .filter_map(|part| part.strip_prefix('{')?.strip_suffix('}'))
            .map(|name| json!({"in":"path","name":name,"required":true,"schema":{"type":"string"}}))
            .collect();
        let query_strings: &[&str] = if route.path.ends_with("/function-receipts") {
            &["cursor", "receipt", "execution_id", "step_run_id", "state"]
        } else {
            &[]
        };
        parameters.extend(query_strings.iter().map(|name| {
            json!({
                "in":"query","name":name,"schema":{"type":"string"}
            })
        }));
        if route.path.ends_with("/function-receipts") || route.path.ends_with("/versions") {
            parameters.push(json!({"in":"query","name":"limit","schema":{"type":"integer","minimum":1,"maximum":100}}));
        }
        if route.path.ends_with("/versions") {
            parameters.push(
                json!({"in":"query","name":"before","schema":{"type":"integer","minimum":1}}),
            );
        }

        let scope = match (route.method, route.path) {
            (_, path) if path.starts_with("/v1/runner-installs/") => "runner:directory",
            (_, path) if path.starts_with("/v1/function-invocations/") => {
                if path.ends_with("/grants")
                    || path.ends_with("/source-execution")
                    || path.ends_with("/receipt-send")
                    || path.ends_with("/receipt-confirm")
                {
                    "runner:release"
                } else {
                    "runner:claim"
                }
            }
            (_, path) if path.starts_with("/v1/step-runs/") => {
                if path.ends_with("function-artifact") {
                    "runner:claim"
                } else {
                    "runner:release"
                }
            }
            (_, path) if path.contains("function-policy") => "project:admin",
            ("POST", path) if path.contains("publish-review") || path.ends_with("/resolve") => {
                "runbooks:publish"
            }
            (_, path) if path.contains("function-tests") => "runbooks:write",
            ("GET", path) if path.ends_with("function-receipts") => "executions:read",
            ("GET", _) => "runbooks:read",
            _ => "runbooks:write",
        };
        let mut responses = Map::new();
        responses.insert(
            route.status.to_string(),
            json!({
                "description":"PostgreSQL function response",
                "content":{"application/json":{"schema":{"type":"object"}}}
            }),
        );
        for status in [
            "400", "401", "403", "404", "409", "412", "413", "422", "428", "429", "503",
        ] {
            responses.insert(
                status.into(),
                problem_response("Function request rejected.", &[]),
            );
        }
        responses["403"]["x-error-codes"] = json!([
            "auth.scope_missing",
            "auth.forbidden",
            "tokens.project_not_covered"
        ]);
        responses.insert(
            "501".into(),
            problem_response(
                "Available only on self-hosted PostgreSQL.",
                &["edition.unsupported"],
            ),
        );
        let mut op = json!({
            "operationId":format!("{}_{}", route.method.to_ascii_lowercase(),
                route.path.trim_start_matches('/').replace(['/', '{', '}'], "_")),
            "description":"PostgreSQL-only function operation.",
            "x-implementation":"implemented",
            "x-edition":"postgres",
            "x-required-scopes":[scope],
            "security":[{"bearerAuth":[]}],
            "parameters":parameters,
            "responses":responses,
        });
        let string = json!({"type":"string"});
        let boolean = json!({"type":"boolean"});
        let object = |required: &[&str], properties: Value| {
            json!({
                "type":"object","required":required,"properties":properties,"additionalProperties":false
            })
        };
        let body = match (route.method, route.path) {
            ("POST", path) if path.ends_with("/functions") => Some(object(
                &["path", "source"],
                json!({"path":string,"name":string,"source":string,"origin":{"type":"object","additionalProperties":true}}),
            )),
            ("PUT", path) if path.ends_with("/function-policy") => Some(object(
                &["enabled", "editors_can_publish"],
                json!({"enabled":boolean,"editors_can_publish":boolean,"group_id":{"type":["string","null"]}}),
            )),
            ("POST", path) if path.ends_with("/reconcile-receipts") => {
                Some(object(&["reason"], json!({"reason":string})))
            }
            ("POST", path) if path.ends_with("/publish-review") => Some(object(&[], json!({}))),
            ("POST", path) if path.ends_with("/publish-review/confirm") => {
                Some(object(&["review_token"], json!({"review_token":string})))
            }
            ("POST", path) if path.ends_with("/function-tests") => Some(object(
                &["source", "runtime", "inputs", "connections"],
                json!({"source":string,"path":string,"runtime":string,"environment":string,
                "inputs":{"type":"object","additionalProperties":true},
                "connections":{"type":"object","additionalProperties":string},"preview":boolean,
                "contract":object(&["inputs","outputs","connections"], json!({
                    "inputs":{"type":"object","additionalProperties":true},
                    "outputs":{"type":"object","additionalProperties":true},
                    "connections":{"type":"array","items":string}
                }))}),
            )),
            ("POST", path) if path.ends_with("/resolve") => Some(object(
                &["action", "reason"],
                json!({
                    "action":{"type":"string","enum":["applied","no_effect_verified"]},
                    "reason":string,"provider_ref":string
                }),
            )),
            ("POST", path) if path.ends_with("/function-receipt/send") => Some(object(
                &["claim", "connection", "route", "request_fingerprint"],
                json!({
                    "claim":{"$ref":"#/components/schemas/ClaimRef"},
                    "connection":string,"route":string,"request_fingerprint":string
                }),
            )),
            ("POST", path) if path.ends_with("/function-receipt/confirm") => Some(object(
                &["claim", "exchange_id", "provider_ref"],
                json!({
                    "claim":{"$ref":"#/components/schemas/ClaimRef"},"exchange_id":string,"provider_ref":string
                }),
            )),
            _ => None,
        };
        if let Some(body) = body {
            op["requestBody"] =
                json!({"required":true,"content":{"application/json":{"schema":body}}});
        }
        paths.entry(route.path).or_insert_with(|| json!({}))[method] = op;
    }
}
