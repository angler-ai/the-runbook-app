use super::*;
use schemars::SchemaGenerator;

pub(super) fn schemas(generator: &mut SchemaGenerator) {
    macro_rules! register {
        ($($ty:ty),+ $(,)?) => { $(let _ = generator.subschema_for::<$ty>();)+ };
    }
    register!(
        GitPublishPolicyRequest,
        GitPublishPolicyView,
        GitStatusView,
        GitReviewView,
        GitReviewItemView,
        GitReviewSummary,
        GitReviewDecisionRequest,
        DirectoryPage<GitReviewSummary>,
        GitProposalRequest,
        GitProposalView,
        GitProposalWork,
        DirectoryPage<GitProposalWork>,
        GitProposalReportRequest,
    );
}

pub(super) fn describe_sync(schemas: &mut Map<String, Value>) {
    schemas.get_mut("SyncFile").unwrap()["description"] = json!(
        "One direct child of the submitted folder and its exact UTF-8 source. The source's metadata.id names the runbook."
    );
    schemas.get_mut("SyncRequest").unwrap()["properties"]["files"]["maxItems"] =
        json!(SYNC_MAX_FILES);
    let item = &mut schemas.get_mut("SyncRunbookView").unwrap()["properties"];
    item["action"]["description"] = json!("create, adopt, update, restore, unchanged or archive");
    item["runbook_version"]["description"] =
        json!("Numbered version when a catalog result exists.");
}

const STATUS: &str = "/v1/projects/{p}/git/status";
const REVIEWS: &str = "/v1/projects/{p}/git/reviews";
const REVIEW: &str = "/v1/projects/{p}/git/reviews/{batch}";
const ITEM: &str = "/v1/projects/{p}/git/reviews/{batch}/items/{slug}";
const DECISION: &str = "/v1/projects/{p}/git/reviews/{batch}/decision";
const POLICY: &str = "/v1/orgs/{org}/git-publish-policy";
const PROPOSE: &str = "/v1/runbooks/{rb}/git/proposals";
const PROPOSAL: &str = "/v1/runbooks/{rb}/git/proposals/{id}";
const WORK: &str = "/v1/projects/{p}/git/proposals";
const REPORT: &str = "/v1/projects/{p}/git/proposals/{id}/report";

pub(super) fn register(paths: &mut Map<String, Value>) {
    for (path, method, request, response, summary) in [
        (
            STATUS,
            "get",
            None,
            "GitStatusView",
            "Read the project's persisted Git status",
        ),
        (
            REVIEWS,
            "get",
            None,
            "DirectoryPage_GitReviewSummary",
            "List Git reviews",
        ),
        (
            REVIEW,
            "get",
            None,
            "GitReviewView",
            "Read the exact review summary and planned items",
        ),
        (
            ITEM,
            "get",
            None,
            "GitReviewItemView",
            "Read one bounded diff from the captured baseline",
        ),
        (
            DECISION,
            "post",
            Some("GitReviewDecisionRequest"),
            "GitReviewSummary",
            "Approve or reject a whole Git review",
        ),
        (
            POLICY,
            "get",
            None,
            "GitPublishPolicyView",
            "Read organization Git publish policy",
        ),
        (
            POLICY,
            "put",
            Some("GitPublishPolicyRequest"),
            "GitPublishPolicyView",
            "Set organization Git publish policy",
        ),
        (
            PROPOSE,
            "post",
            Some("GitProposalRequest"),
            "GitProposalView",
            "Create or edit a proposal from verified source",
        ),
        (
            PROPOSAL,
            "get",
            None,
            "GitProposalWork",
            "Read a proposal and its working source",
        ),
        (
            PROPOSAL,
            "delete",
            None,
            "GitProposalView",
            "Cancel an undelivered proposal",
        ),
        (
            WORK,
            "get",
            None,
            "DirectoryPage_GitProposalWork",
            "List CI work for the exact target",
        ),
        (
            REPORT,
            "post",
            Some("GitProposalReportRequest"),
            "GitProposalView",
            "Report CI intent or result for one proposal revision",
        ),
    ] {
        let browser_only = matches!(path, POLICY | DECISION);
        let ci_only = matches!(path, WORK | REPORT);
        let writing = method != "get";
        let replay = writing && path != POLICY;
        let access = if browser_only {
            json!([{"cookieAuth":[]}])
        } else if ci_only {
            json!([{"bearerAuth":[]}])
        } else {
            json!([{"bearerAuth":[]},{"cookieAuth":[]}])
        };
        let mut params: Vec<_> = path
            .split('/')
            .filter_map(|part| {
                let name = part.strip_prefix('{')?.strip_suffix('}')?;
                Some(json!({"in":"path","name":name,"required":true,"schema":{"type":"string"}}))
            })
            .collect();
        if writing {
            params.push(header(
                "If-Match",
                json!({"type":"string","pattern":"^\"[^\",]+\"$"}),
            ));
        }
        if replay {
            params.push(header(
                "Idempotency-Key",
                json!({"type":"string","minLength":1,"maxLength":256}),
            ));
        }
        match path {
            STATUS => {
                page(&mut params, "proposal_limit", "proposal_cursor");
                page(&mut params, "detached_limit", "detached_cursor");
            }
            REVIEWS | WORK => page(&mut params, "limit", "cursor"),
            _ => {}
        }
        if path == WORK {
            params.extend(["repository_key", "branch", "folder"].map(
                |name| json!({"name":name,"in":"query","required":true,"schema":{"type":"string"}}),
            ));
        }
        let operation_id = format!(
            "{method}_{}",
            path.trim_start_matches('/').replace(['/', '{', '}'], "_")
        );
        let mut op = json!({
            "x-implementation":"implemented",
            "summary":summary,
            "operationId":operation_id,
            "security":access,
            "parameters":params,
            "responses":{
                "200": {
                    "description":"Scoped Git sync response",
                    "content":{"application/json":{"schema":{"$ref":format!("#/components/schemas/{response}")}}}
                },
                "401":problem_response("Authentication required.", &[]),
                "403":problem_response("Permission or credential type required.", &["auth.scope_missing", "tokens.project_not_covered", git_error::BROWSER_REQUIRED]),
                "404":problem_response("Unknown project or resource.", &["resource.not_found"]),
                "503":problem_response("Temporary storage failure.", &[git_error::UNAVAILABLE])
            }
        });
        if path == POLICY {
            op["description"] = json!(
                "Current organization owner using a first-party browser session. Default is required at revision zero."
            );
        } else if path == DECISION {
            op["description"] = json!(
                "First-party browser session for a human project Editor or Admin with runbooks:publish. Approval publishes the entire batch."
            );
        } else if ci_only {
            op["description"] = json!("Project-scoped service token and exact publishing target.");
        }
        if path != POLICY {
            let scope = if writing || ci_only || path == PROPOSAL {
                "runbooks:publish"
            } else {
                "runbooks:read"
            };
            op["x-required-scopes"] = json!([scope]);
        }
        if matches!(
            path,
            REVIEW | DECISION | POLICY | PROPOSE | PROPOSAL | REPORT
        ) {
            op["responses"]["200"]["headers"]["ETag"] = json!({"schema":{"type":"string"}});
        }
        if let Some(schema) = request {
            op["requestBody"] = json!({"required":true,"content":{"application/json":{"schema":{"$ref":format!("#/components/schemas/{schema}")}}}});
        }
        if writing || ci_only {
            op["responses"]["409"] = problem_response(
                "The policy, state, target, or expected base changed.",
                &[
                    git_error::STATE_CONFLICT,
                    git_error::BASE_CHANGED,
                    git_error::POLICY_CHANGED,
                    git_error::TARGET_CONFLICT,
                    git_error::DELIVERY_CONFLICT,
                    "request.idempotency_key_reused",
                ],
            );
        }
        if writing {
            op["responses"]["412"] =
                problem_response("The supplied ETag has changed.", &[git_error::ETAG_CHANGED]);
            let mut missing = vec!["request.if_match_required"];
            if replay {
                missing.push("request.idempotency_key_required");
            }
            op["responses"]["428"] =
                problem_response("Missing conditional or replay header.", &missing);
            op["responses"]["422"] = problem_response(
                "Invalid Git input.",
                &[
                    git_error::INVALID_REASON,
                    git_error::INVALID_TARGET,
                    git_error::INVALID_REPORT,
                ],
            );
        }
        if matches!(path, ITEM | PROPOSAL) {
            op["responses"]["410"] = problem_response(
                "The terminal body has expired.",
                &[git_error::BODIES_EXPIRED],
            );
        }
        paths.entry(path).or_insert_with(|| json!({}))[method] = op;
    }
    paths["/v1/runbooks/{rb}/versions/{version}"]["get"]["responses"]["200"]["headers"]["ETag"] = json!({"description":"Published source ETag for Git proposal creation.", "schema":{"type":"string"}});
    let mut created = paths[PROPOSE]["post"]["responses"]["200"].clone();
    created["description"] = json!("Created a new Git proposal.");
    paths[PROPOSE]["post"]["responses"]["201"] = created;
    paths[PROPOSE]["post"]["description"] = json!(
        "Use the draft ETag to add an app-owned draft, or the numbered version's source ETag for a managed edit or detached version. Use the proposal ETag to edit or replace an existing proposal."
    );
    let sync = &mut paths["/v1/projects/{p}/sync"]["post"];
    sync["description"] = json!(
        "Dry runs validate and require runbooks:read. Real pushes require runbooks:publish. Validated changes stage a review under required or publish under off. An unchanged folder under required records a receipt without staging. A known push replays its current disposition."
    );
    sync["x-required-scopes"] = json!([]);
    sync["x-context-scopes"] = json!({"dry_run":["runbooks:read"],"push":["runbooks:publish"]});
    sync["responses"]["409"] = problem_response(
        "Git state or manifest conflict.",
        &[
            git_error::STATE_CONFLICT,
            git_error::MANIFEST_CONFLICT,
            git_error::BASE_CHANGED,
            git_error::POLICY_CHANGED,
            git_error::TARGET_CONFLICT,
            "request.idempotency_key_reused",
        ],
    );
    sync["responses"]["413"]["x-error-codes"] =
        json!(["spec.source_limit", git_error::SOURCE_LIMIT]);
    sync["responses"]["422"]["x-error-codes"] = json!([
        git_error::ITEM_LIMIT,
        git_error::INVALID_PATH,
        git_error::DUPLICATE_PATH,
        git_error::INVALID_TARGET,
        git_error::INVALID_REPORT,
    ]);
}

fn header(name: &str, schema: Value) -> Value {
    json!({"in":"header","name":name,"required":true,"schema":schema})
}

fn page(params: &mut Vec<Value>, limit: &str, cursor: &str) {
    params.extend([
        json!({"in":"query","name":limit,"schema":{"type":"integer","minimum":1,"maximum":100,"default":100}}),
        json!({"in":"query","name":cursor,"schema":{"type":"string"}}),
    ]);
}
