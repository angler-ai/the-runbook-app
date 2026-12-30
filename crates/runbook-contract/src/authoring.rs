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
        let archive = route.method == "PATCH" && route.path == "/v1/runbooks/{rb}";
        if archive {
            op["description"] = json!(
                "Archive or restore a UI-managed runbook. Requires runbooks:read and runbooks:publish. Existing runs continue. Restoring skips missed ticks and preserves manual pauses."
            );
        }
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
        if archive {
            op["x-required-scopes"] = json!(["runbooks:read", "runbooks:publish"]);
        }
        let mut parameters:Vec<Value>=route.path.split('/').filter_map(|p|p.strip_prefix('{').and_then(|p|p.strip_suffix('}')).map(|name|json!({"name":name,"in":"path","required":true,"schema":{"type":"string"}}))).collect();
        if route.method == "POST" && route.path != "/v1/validate" {
            parameters.push(json!({"name":"Idempotency-Key","in":"header","required":!detach,"schema":{"type":"string","minLength":1,"maxLength":256}}));
        }
        if route.method == "PATCH" && !archive
            || route.method == "POST" && route.path.ends_with("/versions")
        {
            parameters.push(json!({"name":"If-Match","in":"header","required":true,"schema":{"type":"string","pattern":"^\"[^\",]+\"$"},"description":"Exact strong ETag selecting the expected draft revision. Missing 428; wildcard/weak/mismatched/stale 412. A prior successful POST replays before this precondition."}));
        }
        if route
            .response
            .is_some_and(|v| v.starts_with("DirectoryPage"))
        {
            parameters.extend([json!({"name":"limit","in":"query","schema":{"type":"integer","minimum":1,"maximum":100,"default":100}}),json!({"name":"cursor","in":"query","schema":{"type":"string"},"description":"Opaque scope/filter-bound cursor; mismatches return 400 request.invalid_cursor."})]);
        }
        if route.method == "GET" && route.path == "/v1/projects/{p}/runbooks" {
            op["description"] = json!(
                "Includes active and archived runbooks. The CLI and MCP hide archived rows by default and retain the page cursor."
            );
            parameters.push(json!({"name":"calls","in":"query","schema":{"type":"string"},"description":"Latest published version directly calls this project runbook slug. Follow next_cursor even on empty pages."}));
            parameters.extend([json!({"name":"q","in":"query","schema":{"type":"string"},"description":"UI-1: case-insensitive substring over title, slug, description and tags; each field is matched within its first 2,000 characters (UI-1b). Empty means absent. Bound into the cursor. A filtered page may be shorter than limit, even empty, while next_cursor is set: follow next_cursor until it is null; a short page is not the end of the list."}),json!({"name":"tag","in":"query","schema":{"type":"string"},"description":"UI-1: comma-separated tags the runbook must all carry (exact match after trimming). Write a comma inside a tag as \\, and a backslash as \\\\. Empty means absent. Bound into the cursor."})]);
        }
        if route.method == "GET" && route.path == "/v1/projects/{p}/runbooks/{slug}" {
            op["description"] = json!(
                "UI-1c: the project's runbook whose slug is exactly {slug} (case-sensitive; the project by ID or slug), as GET /v1/runbooks/{rb} answers it: the same view, with last_run and active_runs only when the credential also holds executions:read on the project. 404 resource.not_found when no runbook of the project has that slug. Requires runbooks:read."
            );
            if let Some(slug) = parameters.iter_mut().find(|p| p["name"] == "slug") {
                slug["description"] = json!("The runbook's slug (metadata.id), not its rb_ ID.");
            }
        }
        if route.method == "POST" && route.path.ends_with("/versions") {
            op["description"] = json!(
                "Publish the draft. On slack_app.unavailable, detail explains disabled apps and follow-up settings without disclosing inaccessible apps."
            );
            parameters.push(json!({"name":"expected_base","in":"query","schema":{"type":"integer","minimum":0,"maximum":4294967295_u64},"description":"Latest numbered version reviewed by the publisher. Zero requires no numbered version. A mismatch returns 412."}));
        }
        if route.method == "GET" && route.path.ends_with("/versions") {
            parameters.extend([json!({"name":"preview","in":"query","schema":{"type":"boolean","default":false}}),json!({"name":"branch","in":"query","schema":{"type":"string"},"description":"Only with preview=true; never changes latest published."})]);
        }
        if route.method == "GET" && route.path == "/v1/runbooks/{rb}/versions/{version}" {
            parameters.push(json!({"name":"dependencies","in":"query","schema":{"type":"boolean","default":false},"description":"true adds the version's pinned function and skill dependencies (mirror pull). An unresolvable function pin is 422 function.pin_unresolvable."}));
        }
        if route.method == "POST" && route.path == "/v1/projects/{p}/skills" {
            parameters.push(json!({"name":"If-Match","in":"header","required":false,"schema":{"type":"string"},"description":"Optional expected head for the skill name in SKILL.md. Supply a quoted skill- followed by the current hash, or a quoted skill-new when creating a name. A stale head returns 412 skill.head_changed."}));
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
            op["responses"]["412"]["x-error-codes"] = json!(["skill.head_changed"]);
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

pub(super) fn register_functions(paths: &mut Map<String, Value>, schemas: &mut Map<String, Value>) {
    publish_schemas(schemas);

    for route in FUNCTION_ROUTES {
        let method = route.method.to_ascii_lowercase();
        let mut parameters: Vec<_> = route
            .path
            .split('/')
            .filter_map(|part| part.strip_prefix('{')?.strip_suffix('}'))
            .map(|name| json!({"in":"path","name":name,"required":true,"schema":{"type":"string"}}))
            .collect();
        if route.path == "/v1/me/publication-reviews" {
            paths.entry(route.path).or_insert_with(|| json!({}))[method] = json!({
                "operationId":"get_v1_me_publication_reviews","description":"Browser session only. Open publication reviews eligible for this viewer, or this session's own submissions.","security":[{"bearerAuth":[]}],"x-required-scopes":["runbooks:read","runbooks:publish"],
                "parameters":[{"name":"view","in":"query","schema":{"type":"string","enum":["review","mine"]}},{"name":"project","in":"query","schema":{"type":"string"}},{"name":"limit","in":"query","schema":{"type":"integer","minimum":1,"maximum":100}},{"name":"cursor","in":"query","schema":{"type":"string"}}],
                "responses":{"200":{"description":"Eligible proposals","content":{"application/json":{"schema":{"type":"object","required":["items","next_cursor"],"properties":{"next_cursor":{"type":["string","null"]},"items":{"type":"array","items":{"type":"object","required":["project_id","runbook_id","slug","proposal_id","expires_at","action"],"properties":{"project_id":{"type":"string"},"runbook_id":{"type":"string"},"slug":{"type":"string"},"proposal_id":{"type":"string"},"expires_at":{"type":"integer"},"action":{"type":"string","enum":["review","withdraw"]}}}}}}}}},"400":super::problem_response("Invalid cursor or filter",&["request.invalid_query","request.invalid_cursor"]),"403":super::problem_response("Browser access required",&["auth.forbidden"])}
            });
            continue;
        }
        let runs = route.path.ends_with("/runs");
        let query_strings: &[&str] = if runs {
            &["status", "version", "runbook", "cursor"]
        } else if route.path.ends_with("/function-receipts") {
            &["cursor", "receipt", "execution_id", "step_run_id", "state"]
        } else if route.path.ends_with("/publish-proposals") {
            &["cursor", "status"]
        } else {
            &[]
        };
        parameters.extend(query_strings.iter().map(|name| {
            json!({
                "in":"query","name":name,"schema":{"type":"string"}
            })
        }));
        if runs {
            parameters.push(json!({"in":"query","name":"range","schema":{"type":"string","enum":["24h","7d","30d"],"default":"7d"}}));
        }
        if runs
            || route.path.ends_with("/function-receipts")
            || route.path.ends_with("/versions")
            || route.path.ends_with("/publish-proposals")
        {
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
            (_, path) if path.contains("function-policy") || path.ends_with("/publish-policy") => {
                "project:admin"
            }
            (_, path) if path.contains("/publish-proposals") => "runbooks:publish",
            ("POST", path) if path.contains("publish-review") || path.ends_with("/resolve") => {
                "runbooks:publish"
            }
            (_, path) if path.contains("function-tests") || path.ends_with("/test-runs") => {
                "runbooks:write"
            }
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
        let test_check = route.path.ends_with("/test-runs") && route.method == "GET";
        let draft_test = route.path.ends_with("/test-runs") && !test_check;
        if test_check {
            let string = json!({"type":"string"});
            responses["200"] = json!({
                "description":"Steps a test would block, in runbook order. Empty when none are.",
                "content":{"application/json":{"schema":{
                    "type":"object","required":["revision","blocked_steps"],"additionalProperties":false,
                    "properties":{
                        "revision":{"type":"integer","minimum":1},
                        "blocked_steps":{"type":"array","items":{
                            "type":"object","required":["step_id","title","code","message"],
                            "additionalProperties":false,
                            "properties":{"step_id":string,"title":string,"code":string,"message":string}
                        }}
                    }
                }}}
            });
        }
        if draft_test {
            responses["201"] = json!({"description":"Sealed private test run","content":{"application/json":{"schema":{"$ref":"#/components/schemas/ExecutionView"}}}});
        }
        let reviewing = route.path.ends_with("/publish-review");
        let confirming = route.path.ends_with("/publish-review/confirm");
        let policy = route.path.ends_with("/publish-policy");
        let proposals = route.path.contains("/publish-proposals");
        let withdraw = route.path.ends_with("/withdraw");
        let decision = proposals && route.method == "POST" && !withdraw;
        if draft_test || reviewing || confirming || (policy && route.method == "PUT") {
            parameters.push(
                json!({"name":"If-Match","in":"header","required":true,"schema":{"type":"string"}}),
            );
        }
        if draft_test || confirming || decision {
            parameters.push(json!({"name":"Idempotency-Key","in":"header","required":true,"schema":{"type":"string","minLength":1,"maxLength":256}}));
        }
        if reviewing || confirming {
            responses["409"]["x-error-codes"] =
                json!(["function.review_stale", "request.idempotency_key_reused"]);
            responses["412"]["x-error-codes"] = json!(["catalog.draft_conflict"]);
            responses["422"]["x-error-codes"] = json!([
                "function.review_not_required",
                "spec.function_runner_unavailable",
                "spec.function_image_retired"
            ]);
            responses["428"]["x-error-codes"] = json!([
                "request.if_match_required",
                "request.idempotency_key_required"
            ]);
            responses["429"]["x-error-codes"] = json!(["publish.rate_limited"]);
            responses["429"]["headers"]["Retry-After"] = json!({"schema":{"type":"integer"}});
        }
        if decision {
            responses["409"]["x-error-codes"] = json!([
                "publish.proposal_stale",
                "publish.proposal_closed",
                "request.idempotency_key_reused"
            ]);
            responses["428"]["x-error-codes"] = json!(["request.idempotency_key_required"]);
        }
        if withdraw {
            responses["409"]["x-error-codes"] = json!(["publish.proposal_closed"]);
        }
        if route.path.ends_with("/approve") {
            responses["422"]["x-error-codes"] = json!(["spec.function_runner_unavailable"]);
        }
        if policy && route.method == "PUT" {
            responses["412"]["x-error-codes"] = json!(["publish.policy_changed"]);
        }
        if decision || confirming || policy && route.method == "PUT" {
            responses["403"]["x-error-codes"] = json!([
                "auth.scope_missing",
                "auth.forbidden",
                "auth.mfa_step_up",
                "auth.browser_session_required",
                "function.publish_forbidden"
            ]);
        }
        if route.path.ends_with("/approve") {
            // The project requires an independent reviewer.
            responses["403"]["x-error-codes"]
                .as_array_mut()
                .expect("decision routes list 403 codes")
                .push(json!("publish.independent_review_required"));
        }
        let typed = |name: &str, description: &str| {
            json!({
                "description":description,
                "content":{"application/json":{"schema":{"$ref":format!("#/components/schemas/{name}")}}}
            })
        };
        if reviewing {
            responses["200"] = typed(
                "FunctionPublishReview",
                "Reviewed draft, or blocked with diagnostics.",
            );
        } else if confirming {
            responses["201"] = typed("PublishedVersionView", "Published version.");
            responses.insert(
                "202".into(),
                typed(
                    "PublishProposalAccepted",
                    "Approval requested. No version has been published.",
                ),
            );
        } else if policy {
            responses["200"] = typed(
                "ProjectPublishPolicy",
                "Current project publication policy.",
            );
        } else if decision {
            responses["200"] = typed(
                if route.path.ends_with("/approve") {
                    "PublishProposalApproved"
                } else {
                    "PublishProposalRejected"
                },
                "Recorded proposal decision.",
            );
        } else if withdraw {
            responses["200"] = typed("PublishProposalWithdrawn", "Proposal withdrawn.");
        } else if proposals {
            responses["200"] = typed(
                if route.path.ends_with("/publish-proposals") {
                    "PublishProposalPage"
                } else {
                    "PublishProposalDetail"
                },
                "Visible publication proposals.",
            );
        }
        if policy || reviewing {
            responses["200"]["headers"]["ETag"] = json!({"schema":{"type":"string"}});
        }
        let mut op = json!({
            "operationId":format!("{}_{}", route.method.to_ascii_lowercase(),
                route.path.trim_start_matches('/').replace(['/', '{', '}'], "_")),
            "description":if test_check {
                "Names the steps a test of the saved draft would block because of their connections. Starts nothing. Steps inside a called runbook are not listed."
            } else if draft_test {
                "Human editors can seal a saved revision for seven days. An agent with a reachable host labelled write returns 422 test.write_connection before start. Other steps needing write access are blocked before dispatch."
            } else if reviewing {
                "A function.binding_unavailable blocker names the step_id and connection and includes a message."
            } else if confirming {
                "Revalidates the sealed review. A browser checks sensitive MFA. Authorized headless callers publish or open a proposal according to the project policy."
            } else if decision {
                "Requires a current project admin in a browser with fresh MFA and an idempotency key."
            } else if withdraw {
                "Withdraws an open proposal owned by the submitting credential or grant, or by decision of a browser project admin."
            } else if policy && route.method == "PUT" {
                "Requires a current project admin in a browser with fresh MFA and the policy ETag."
            } else { "Function operation." },
            "x-implementation":"implemented",
            "x-required-scopes":[scope],
            "security":[{"bearerAuth":[]}],
            "parameters":parameters,
            "responses":responses,
        });
        if runs || route.path.ends_with("/runs/{run}") {
            op["x-required-scopes"] = json!(["runbooks:read", "executions:read"]);
            op["description"] = json!(
                "Only visible attempts, newest first. Webhooks also require webhooks:manage. Standalone drafts are private to the testing browser user. Filter by runbook slug or ID and version number or draft. Metrics cover up to 10,000 matching attempts."
            );
            op["responses"]["200"] = typed(
                route.response.unwrap(),
                "Visible function runs and metrics or one attempt.",
            );
            op["responses"]["410"] =
                problem_response("Run data expired.", &["execution.history_expired"]);
        }
        let string = json!({"type":"string"});
        let boolean = json!({"type":"boolean"});
        let object = |required: &[&str], properties: Value| {
            json!({
                "type":"object","required":required,"properties":properties,"additionalProperties":false
            })
        };
        let body = match (route.method, route.path) {
            ("PUT", _) if policy => Some(object(
                &["agent_publish"],
                json!({
                    "agent_publish":{"$ref":"#/components/schemas/AgentPublish"},
                    "independent_review":{"type":"boolean","description":"A proposal that isn't non-widening needs an approver other than its proposer, the proposing agent's sponsor, and the proposing token's creator and owner. Omitted: unchanged."}
                }),
            )),
            ("POST", path) if decision => Some(object(
                &["review_digest"],
                if path.ends_with("/reject") {
                    json!({"review_digest":string,"reason":{"type":"string","maxLength":2048}})
                } else {
                    json!({"review_digest":string})
                },
            )),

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
            ("POST", path) if path.ends_with("/test-runs") => Some(object(
                &[],
                json!({"inputs":{"type":"object","additionalProperties":true},"fields":{"type":"object","additionalProperties":true}}),
            )),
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

fn publish_schemas(schemas: &mut Map<String, Value>) {
    let reference = |name: &str| json!({"$ref":format!("#/components/schemas/{name}")});
    let array = |schema: Value| json!({"type":"array","items":schema});
    let string = json!({"type":"string"});
    let optional = json!({"type":["string","null"]});
    let integer = json!({"type":"integer"});
    let optional_int = json!({"type":["integer","null"]});
    let object = |properties: Value| {
        let required: Vec<_> = properties.as_object().unwrap().keys().collect();
        json!({"type":"object","required":required,"properties":properties,"additionalProperties":false})
    };
    let class = reference("PublishClassification");
    let reasons = array(reference("PublishReachReason"));
    schemas.extend([
        ("AgentPublish".into(), json!({"type":"string","enum":["auto","non_widening","propose"]})),
        ("PublishClassification".into(), json!({"type":"string","enum":["non_widening","widening","destructive","unknown"]})),
        ("PublishProposalStatus".into(), json!({"type":"string","enum":["open","approved","rejected","withdrawn","stale","expired"]})),
        ("PublishReachReason".into(), object(json!({"code":string,"path":string,"before":optional,"after":optional}))),
        ("ProjectPublishPolicy".into(), object(json!({
            "agent_publish":reference("AgentPublish"),"revision":integer,"changed_by":optional,"changed_at_ms":optional_int,
            "independent_review":{"type":"boolean"},
        }))),
        ("PublishReviewStep".into(), object(json!({
            "node":string,"source_digest":optional,
            "version":{"anyOf":[reference("FunctionVersionPin"),{"type":"null"}]},
            "inputs":{},"outputs":{},
            "execution":{"anyOf":[reference("FunctionExecutionPin"),{"type":"null"}]},
            "environment":{"anyOf":[reference("FunctionEnvironmentRelease"),{"type":"null"}]},
            "connections":{"type":"object","additionalProperties":true},
        }))),
    ]);
    let issue = array(
        json!({"type":"object","required":["code"],"properties":{"code":string,"path":string,"message":optional},"additionalProperties":true}),
    );
    let review = json!({
        "draft_revision":integer,"base_version_id":optional,
        "classification":{"anyOf":[class,{"type":"null"}]},"reasons":reasons,
        "disposition":{"type":"string","enum":["direct","proposal","blocked"]},
        "diagnostics":issue,"blockers":issue,"warnings":issue,
        "functions":array(object(json!({
            "before":{"anyOf":[reference("PublishReviewStep"),{"type":"null"}]},
            "after":{"anyOf":[reference("PublishReviewStep"),{"type":"null"}]}
        }))),
        "artifacts":{"type":"object","additionalProperties":string},
    });
    let mut prepare = review.clone();
    prepare["review_token"] = optional.clone();
    schemas.insert("FunctionPublishReview".into(), object(prepare));
    let mut stored = review;
    stored["before_source"] = optional.clone();
    stored["after_source"] = optional.clone();
    schemas.insert("StoredPublishReview".into(), object(stored));

    let summary = json!({
        "proposal_id":string,"status":reference("PublishProposalStatus"),"review_url":string,
        "runbook_id":string,"runbook_slug":string,"draft_revision":integer,"base_version_id":optional,
        "classification":class,"proposer":{"type":"object","additionalProperties":true},
        "slack_notification_failed":{"type":"boolean"},
        "created_at":integer,"expires_at":integer,"decided_at":optional_int,"approver":optional,"result_version_id":optional,
    });
    schemas.insert("PublishProposal".into(), object(summary.clone()));
    let mut detail = summary;
    detail["review_digest"] = string.clone();
    detail["snapshot_digest"] = string.clone();
    detail["reasons"] = reasons;
    detail["review"] = reference("StoredPublishReview");
    schemas.extend([
        ("PublishProposalDetail".into(), object(detail)),
        (
            "PublishProposalPage".into(),
            object(json!({
                "items":array(reference("PublishProposal")), "next_cursor":optional,
            })),
        ),
        (
            "PublishProposalAccepted".into(),
            object(json!({
                "status":{"const":"open"},"proposal_id":string,"draft_revision":integer,
                "classification":class,"expires_at":integer,"review_url":string,
            })),
        ),
        (
            "PublishProposalApproved".into(),
            object(json!({
                "status":{"const":"approved"},"version":reference("PublishedVersionView"),
            })),
        ),
        (
            "PublishProposalWithdrawn".into(),
            object(json!({"status":{"const":"withdrawn"}})),
        ),
        (
            "PublishProposalRejected".into(),
            object(json!({"status":{"const":"rejected"}})),
        ),
    ]);
}
