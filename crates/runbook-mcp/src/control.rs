//! Fixed API operations shared by the CLI and MCP. A caller can supply
//! individual path segments, never a URL, method or arbitrary headers.
use crate::{
    backend::{BackendError, HttpCall},
    ops,
};
use serde_json::{Value, json};

#[derive(Debug)]
pub struct Route {
    pub command: &'static str,
    pub tool: &'static str,
    pub method: &'static str,
    pub path: &'static str,
    pub help: &'static str,
    pub required: &'static [&'static str],
    pub optional: &'static [&'static str],
}

pub(crate) const fn route(
    command: &'static str,
    tool: &'static str,
    method: &'static str,
    path: &'static str,
    help: &'static str,
    required: &'static [&'static str],
    optional: &'static [&'static str],
) -> Route {
    Route {
        command,
        tool,
        method,
        path,
        help,
        required,
        optional,
    }
}

const FILTERS: &[&str] = &[
    "tz",
    "project",
    "runbook",
    "status",
    "start_kind",
    "runner_group",
    "agent",
    "model",
];
const PAGE: &[&str] = &["cursor", "limit"];
// Browser operations have no HTTP method. Clients only display their handoff.
#[rustfmt::skip]
pub static ROUTES:&[Route]=&[
    route("spec check","","POST","/v1/validate","Validate a local spec on the server, optionally resolving project references.",&["file"],&["project"]),
    route("run archive","get_archived_run","GET","/v1/executions/{execution_id}/archive","Read an archived run.",&[],&[]),
    route("run document","get_run_document","GET","/v1/executions/{execution_id}/document","Read the execution document. Header unstarted_steps contains display-only steps without IDs.",&[],&[]),
    route("run rerun-form","get_rerun_form","GET","/v1/executions/{execution_id}/rerun-form","Read inputs for rerunning an execution.",&[],&["version"]),
    route("run continuation","preview_continuation","GET","/v1/executions/{execution_id}/continuation","Preview repeated work and get the source sequence.",&[],&[]),
    route("run continue","continue_execution","POST","/v1/executions/{execution_id}/continue","Continue from the previewed source sequence.",&["source_sequence"],&[]),
    route("run comment list","list_run_comments","GET","/v1/executions/{execution_id}/comments","Read comments. Pass next_cursor as cursor for more.",&[],&["step_run_id","cursor"]),
    route("run comment add","change_run_comment","POST","/v1/executions/{execution_id}/comments","Add a comment as yourself or a sponsored agent with everyday actions enabled.",&["body"],&["step_run_id","mentions"]),
    route("run comment edit","change_run_comment","PATCH","/v1/executions/{execution_id}/comments/{comment_id}","Edit your comment at its current revision.",&["body","revision"],&["step_run_id","mentions"]),
    route("run comment delete","change_run_comment","DELETE","/v1/executions/{execution_id}/comments/{comment_id}","Delete a comment at its current revision.",&["revision"],&[]),
    route("step reassign","reassign_step","POST","/v1/step-runs/{step_run_id}/reassign","Reassign a step at its current revision. Agents need everyday actions enabled and cannot reassign approvals.",&["to","revision"],&["reason"]),
    route("run record-result","record_late_result","POST","/v1/step-runs/{step_run_id}/overrides","Amend a timed-out step without running it again. Human project admins.",&["reason","outputs"],&["summary","verdict"]),
    route("run test-check","check_runbook_draft_test","GET","/v1/runbooks/{runbook}/test-runs","List the steps a draft test would block because of their connections. Starts nothing. Agents need everyday actions enabled. Functions require the browser.",&[],&[]),
    route("run test","test_runbook_draft","POST","/v1/runbooks/{runbook}/test-runs","Test a draft revision. A write-labelled agent host blocks the test before it starts. Other steps that need write access fail when reached. List them first with check_runbook_draft_test (runbook run test-check). Agents need everyday actions enabled. Functions require the browser.",&["revision"],&["inputs","fields"]),
    route("org assistant settings","get_assistant_settings","GET","/v1/orgs/{org}/assistant","Read assistant settings and the current ETag.",&[],&[]),
    route("org assistant update","update_assistant_settings","PUT","/v1/orgs/{org}/assistant","Set assistant settings using the current ETag and a complete settings object.",&["file","etag"],&[]),
    route("org assistant usage","get_assistant_usage","GET","/v1/orgs/{org}/assistant/usage","Read assistant spend by person for inclusive UTC dates.",&["from","to"],&[]),
    route("org assistant list","list_assistant_conversations","GET","/v1/orgs/{org}/assistant/conversations","List your conversations.",&[],&[]),
    route("org assistant create","create_assistant_conversation","POST","/v1/orgs/{org}/assistant/conversations","Start a private conversation.",&[],&[]),
    route("org assistant get","get_assistant_conversation","GET","/v1/orgs/{org}/assistant/conversations/{id}","Read your conversation.",&[],&[]),
    route("org assistant delete","delete_assistant_conversation","DELETE","/v1/orgs/{org}/assistant/conversations/{id}","Delete your conversation.",&[],&[]),
    route("org analytics summary","org_analytics","GET","/v1/orgs/{org}/analytics/summary","Summarize usage between dates (YYYY-MM-DD).", &["from","to"],FILTERS),
    route("org agent-actions","get_agent_actions","GET","/v1/orgs/{org}/agent-actions","Read whether sponsored agents can perform everyday actions. Only an owner can change this in the browser.",&[],&[]),
    route("org analytics series","org_analytics","GET","/v1/orgs/{org}/analytics/series","Group usage by day or month.",&["from","to","bucket"],&["tz","split","project","runbook","status","start_kind","runner_group","agent","model"]),
    route("org analytics breakdown","org_analytics","GET","/v1/orgs/{org}/analytics/breakdown","Group usage by dimension.",&["from","to","by"],&["tz","sort","order","limit","project","runbook","status","start_kind","runner_group","agent","model"]),
    route("org analytics runs","org_analytics","GET","/v1/orgs/{org}/analytics/runs","Read matching runs. Continue with before.",&["from","to"],&["tz","bucket","split","by","key","date","before","project","runbook","status","start_kind","runner_group","agent","model"]),
    route("org slack-app list","list_slack_apps","GET","/v1/orgs/{org}/slack-apps","List Slack app names, slugs, allowed projects and enabled state as a signed-in organization admin.",&[],&[]),
    route("org slack-app get","get_slack_app","GET","/v1/orgs/{org}/slack-apps/{app_id}","Read Slack app settings.",&[],&[]),
    route("org slack-app manifest","get_slack_manifest","GET","/v1/orgs/{org}/slack-apps/{app_id}/manifest","Read a Slack app manifest.",&[],&[]),
    route("org slack-app preview","preview_slack_manifest","POST","/v1/orgs/{org}/slack-apps/manifest","Prepare a Slack manifest for a new app.",&["name","follow_ups"],&[]),
    route("org slack-app create","","POST","/v1/orgs/{org}/slack-apps","Open Organization settings to manage Slack apps in the browser.",&["file"],&[]),
    route("org slack-app update","update_slack_app","PUT","/v1/orgs/{org}/slack-apps/{app_id}","Open Organization settings to manage Slack apps in the browser.",&["file"],&[]),
    route("org slack-app delete","delete_slack_app","DELETE","/v1/orgs/{org}/slack-apps/{app_id}","Open Organization settings to manage Slack apps in the browser.",&[],&[]),
    route("org slack-app test","test_slack_app","POST","/v1/orgs/{org}/slack-apps/{app_id}/test","Open Organization settings to manage Slack apps in the browser.",&[],&[]),
    route("metrics summary","get_runbook_metrics","GET","/v1/projects/{project}/runbooks/{runbook}/metrics","Use --bucket run for the last 24 hours (latest 500 per metric), or day/month with --from and --to.",&["bucket"],&["from","to","tz","status","version"]),
    route("metrics values","get_runbook_metrics","GET","/v1/projects/{project}/runbooks/{runbook}/metrics/values","Read the runs behind a metric point. Pass next as before to continue.",&["from","to","bucket","key","date"],&["tz","status","version","before"]),
    route("schedule list","list_schedules","GET","/v1/projects/{project}/schedules","Read published triggers and recent history.",&[],&["runbook"]),
    route("schedule pause","change_schedule","PUT","/v1/projects/{project}/schedules","Pause a published schedule by runbook ID and trigger ID.",&["runbook","trigger"],&[]),
    route("schedule resume","change_schedule","PUT","/v1/projects/{project}/schedules","Resume a published schedule.",&["runbook","trigger"],&[]),
    route("function policy","get_function_policy","GET","/v1/projects/{project}/function-policy","Read function policy as a human project admin.",&[],&[]),
    route("function receipts list","list_function_receipts","GET","/v1/projects/{project}/function-receipts","Read receipts. Pass next_cursor as cursor for more.",&[],&["receipt","execution_id","step_run_id","state","cursor","limit"]),
    route("function runs","list_function_runs","GET","/v1/projects/{project}/functions/{name}/runs","List visible attempts with per-version metrics. Range 24h, 7d or 30d. Use a version number or draft and pass next_cursor as cursor.",&[],&["range","status","version","runbook","cursor","limit"]),
    route("function run","get_function_run","GET","/v1/projects/{project}/functions/{name}/runs/{run}","Read one visible attempt, its input, output and logs using an ID from list_function_runs.",&[],&[]),
    route("function receipts get","get_invocation_receipt","GET","/v1/projects/{project}/function-invocations/{invocation}/receipt","Read a webhook invocation receipt.",&[],&[]),
    route("sync reviews","list_git_reviews","GET","/v1/projects/{project}/git/reviews","List Git reviews. Pass next_cursor as cursor for more.",&[],PAGE),
    route("sync review","get_git_review","GET","/v1/projects/{project}/git/reviews/{batch}","Read a Git review batch.",&[],&[]),
    route("sync review-item","get_git_review_item","GET","/v1/projects/{project}/git/reviews/{batch}/items/{slug}","Read a reviewed runbook.",&[],&[]),
    route("sync status","get_git_status","GET","/v1/projects/{project}/git/status","Read sync status. Continue each list with its cursor.",&[],&["proposal_cursor","detached_cursor"]),
    route("sync propose","propose_git_change","POST","/v1/runbooks/{runbook}/git/proposals","Submit GitProposalRequest JSON with the source or proposal ETag.",&["file","etag"],&[]),
    route("sync proposal","get_git_proposal","GET","/v1/runbooks/{runbook}/git/proposals/{proposal}","Read a Git publication proposal.",&[],&[]),
    route("sync cancel-proposal","cancel_git_proposal","DELETE","/v1/runbooks/{runbook}/git/proposals/{proposal}","Cancel a Git proposal at its current ETag.",&["etag"],&[]),
    route("project proposal","get_publish_proposal","GET","/v1/projects/{project}/publish-proposals/{proposal}","Read a publication proposal.",&[],&[]),
    route("project test-slack","test_project_slack","POST","/v1/projects/{project}/slack/test","Send a Slack test notification.",&[],&[]),
    route("project clear-vars","clear_project_vars","DELETE","/v1/projects/{project}/vars","Remove all project variables at the given revision.",&["revision"],&[]),
    route("runbook archive","set_runbook_archive","PATCH","/v1/runbooks/{runbook}","Archive a runbook or restore it with archived=false.",&["archived"],&[]),
    route("runbook detach","","POST","/v1/runbooks/{runbook}/detach","Detach a runbook from Git.",&[],&[]),
    route("runbook diff","diff_runbook_versions","GET","/v1/runbooks/{runbook}/versions/{a}/diff/{b}","Compare two published versions.",&[],&[]),
    route("memory get","get_memory","GET","/v1/memory/{memory_id}","Read one memory entry.",&[],&[]),
    route("org audit","org_audit","","/settings/organization","Organization admins can read and export audit events in the browser.",&[],&["org","csv"]),
    route("org git-publish-policy","git_publish_policy","","/settings/organization","Organization owners manage Git publish policy in the browser.",&[],&["org"]),
    route("user role","user_role","","/settings/organization","Organization admins change roles in the browser.",&["user"],&["org"]),
    route("user offboarding","user_offboarding","","/settings/organization","Organization admins review offboarding in the browser.",&["user"],&["org"]),
    route("project function-capacity","function_capacity","","/settings/organization","Organization admins manage capacity in the browser.",&["project"],&["org"]),
    route("function test","test_function","","/p/{project}/functions","Editors test unpublished code in the browser.",&[],&[]),
    route("function receipts resolve","resolve_function_receipt","","/p/{project}/receipts","Publishers resolve uncertain outcomes in the browser.",&[],&[]),
];

/// Additional management operations whose CLI implementations predate ROUTES.
#[rustfmt::skip]
pub static EXTRA:&[Route]=&[
    route("project var replace","replace_project_vars","PUT","/v1/projects/{project}/vars","Replace every project variable at the revision from list_project_vars.",&["revision","declarations","values"],&[]),
    route("whoami","get_identity","GET","/v1/me","Read current identity, organization and scopes.",&[],&[]),
    route("token list","list_tokens","GET","/v1/tokens","Read token metadata. Pass next_cursor as cursor for more.",&[],&["cursor","limit"]),
    route("token revoke","revoke_token","DELETE","/v1/tokens/{id}","Revoke a token by ID. Requires a person's credential.",&[],&[]),
    route("run revoke-token","revoke_execution_credential","DELETE","/v1/executions/{execution_id}/credentials/{family}","Revoke an execution credential family as issuer or admin.",&[],&[]),
    route("invitation create","create_invitation","POST","/v1/orgs/{org}/invitations","Invite by email as an organization admin. Reuse the same key on retry.",&["email"],&["name","role","projects"]),
    route("invitation revoke","revoke_invitation","DELETE","/v1/orgs/{org}/invitations/{invitation_id}","Revoke a pending invitation.",&[],&[]),
    route("user create","create_user","POST","/v1/orgs/{org}/users","Create a user as an organization admin.",&["name"],&[]),
    route("user deactivate","update_user","PATCH","/v1/orgs/{org}/users/{user_id}","Deactivate or reactivate a user.",&["active"],&[]),
    route("team member add","add_team_member","POST","/v1/orgs/{org}/teams/{team}/members","Add a user to a team.",&["user_id"],&[]),
    route("team member remove","remove_team_member","DELETE","/v1/orgs/{org}/teams/{team}/members/{user_id}","Remove a user from a team.",&[],&[]),
    route("project member add","add_project_member","POST","/v1/projects/{project}/members","Grant a user a project role.",&["user_id","role"],&[]),
    route("project member remove","remove_project_member","DELETE","/v1/projects/{project}/members/{user_id}","Remove a project role.",&[],&[]),
    route("project publish-policy get","get_publish_policy","GET","/v1/projects/{project}/publish-policy","Read publication policy as a human project admin.",&[],&[]),
    route("trigger list","list_triggers","GET","/v1/projects/{project}/runbooks/{runbook}/triggers","Read published webhook triggers and signing status.",&[],&[]),
    route("trigger policy","get_trigger_policy","GET","/v1/projects/{project}/trigger-policy","Read trigger authentication policy.",&[],&[]),
    route("run evidence","get_execution_evidence","GET","/v1/executions/{execution_id}/evidence","Read one evidence record by evidence_id. Download links stay private.",&[],&["evidence_id"]),
    route("memory history","list_memory_revisions","GET","/v1/memory/{memory_id}/revisions","Read history as a person. Continue with next_cursor.",&[],&["cursor","limit"]),
    route("function usage","get_function_usage","GET","/v1/projects/{project}/functions/{name}/usage","Find versions using a function.",&[],&[]),
    route("run start","get_run_form","GET","/v1/runbooks/{runbook}/versions/{version}/form","Read a published version's input form.",&[],&[]),
    route("sync push","sync_runbooks","POST","/v1/projects/{project}/sync","Submit a SyncRequest including files, dry_run and prune.",&["change"],&[]),
    route("skill push","push_skill","POST","/v1/projects/{project}/skills","Upload skill files with paths, base64 content and ./skills/name reference.",&["files","reference"],&[]),
    route("runner config-policy get","get_runner_config_policy","GET","/v1/orgs/{org}/runner/config-policy","Read the runner configuration review policy.",&[],&[]),
    route("runner setup-progress","get_runner_setup_progress","GET","/v1/runners/{install_id}/proxy/runner/v1/setup-progress","Inspect runner setup progress.",&[],&["connection","agent"]),
    route("runner presets","list_runner_presets","GET","/v1/runners/{install_id}/proxy/runner/v1/presets","Read connection presets.",&[],&[]),
    route("runner transcript","get_runner_transcript","GET","/v1/runners/{install_id}/proxy/runner/v1/transcripts/{step_run_id}","Read transcript rows. Resume after the last seq.",&[],&["after","claim_id"]),
    route("runner credential delete","delete_runner_credential","DELETE","/v1/runners/{install_id}/proxy/runner/v1/credentials/{credential_id}","Delete a runner credential at its ETag.",&["etag"],&[]),
    route("runner credential test","test_runner_credential","POST","/v1/runners/{install_id}/proxy/runner/v1/credentials/{credential_id}/test","Test a configured credential.",&[],&[]),
    route("runner proposal reject","reject_runner_proposal","POST","/v1/runners/{install_id}/proxy/runner/v1/proposals/{proposal}/reject","Reject a proposal. Supply the digest for reviewed changes.",&[],&["review_digest"]),
];

impl Route {
    pub fn segments(&self) -> impl Iterator<Item = &'static str> {
        self.path
            .split('/')
            .filter_map(|s| s.strip_prefix('{')?.strip_suffix('}'))
    }
    pub fn writes(&self) -> bool {
        !matches!(self.method, "" | "GET")
    }
    pub fn fields(&self) -> impl Iterator<Item = (&'static str, bool)> {
        self.segments()
            .chain(self.required.iter().copied())
            .map(|k| (k, true))
            .chain(self.optional.iter().copied().map(|k| (k, false)))
            .chain(self.writes().then_some(("idempotency_key", false)))
            // Browser handoffs do not accept a request body or credentials.
            .filter(|_| !self.slack_browser_only())
    }
    pub fn expand(&self, a: &Value) -> Result<String, BackendError> {
        let mut path = self.path.to_owned();
        for key in self.segments() {
            let value = a[key].as_str().unwrap_or_default();
            let value = if key == "name"
                && matches!(self.tool, "list_function_runs" | "get_function_run")
                && !matches!(value, "." | "..")
                && runbook_core::function_store::valid_identity(value)
            {
                value
            } else if self.path.starts_with("/v1/runners/") {
                ops::runner_segment(value)?
            } else {
                ops::check_segment(key, value)?
            };
            path = path.replace(&format!("{{{key}}}"), value);
        }
        Ok(path)
    }
    pub fn slack_browser_only(&self) -> bool {
        matches!(
            self.command,
            "org slack-app create"
                | "org slack-app update"
                | "org slack-app delete"
                | "org slack-app test"
        )
    }
    pub fn request(&self, a: &Value, key: Option<String>) -> Result<HttpCall, BackendError> {
        if self.command == "metrics summary"
            && ["key", "date", "before"].iter().any(|k| a.get(k).is_some())
        {
            return Err(BackendError::Usage(
                "key, date and before apply only to metrics values".into(),
            ));
        }
        let mut call = HttpCall::get(self.expand(a)?);
        call.method = self.method;
        let mut body = json!({});
        for &k in self.required.iter().chain(self.optional) {
            if let Some(value) = a.get(k) {
                if self.method == "GET" {
                    // Only the metrics status/version filters can be arrays.
                    for item in value
                        .as_array()
                        .map(Vec::as_slice)
                        .unwrap_or(std::slice::from_ref(value))
                    {
                        call = call.query(
                            k,
                            item.as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| item.to_string()),
                        );
                    }
                } else {
                    body[k] = value.clone();
                }
            } else if self.required.contains(&k) {
                return Err(BackendError::Usage(format!("missing {k}")));
            }
        }
        if !self.writes() {
            return Ok(call);
        }
        call.idempotency_key = key;
        match self.command {
            "run comment edit" | "run comment delete" => {
                call.if_match = Some(format!("\"{}\"", a["revision"]));
                body.as_object_mut().unwrap().remove("revision");
            }
            "run test" => {
                call.if_match = Some(format!(
                    "\"draft-{}-{}\"",
                    a["runbook"].as_str().unwrap(),
                    a["revision"]
                ));
                body.as_object_mut().unwrap().remove("revision");
            }
            "project clear-vars" | "project var replace" => {
                call.if_match = Some(format!("\"vars-{}\"", a["revision"]));
                body.as_object_mut().unwrap().remove("revision");
            }
            "spec check" => {
                body.as_object_mut().unwrap().remove("file");
                body["source"] = a["file"].clone();
            }
            "run record-result" => {
                body = json!({"reason":a["reason"],"to":{"status":"timed_out","outputs":a["outputs"],"summary":a["summary"],"verdict":a["verdict"]}})
            }
            "schedule pause" | "schedule resume" => {
                body = json!({"runbook_id":a["runbook"],"trigger_id":a["trigger"],"paused":self.command=="schedule pause"})
            }
            "org slack-app create"
            | "org slack-app update"
            | "sync propose"
            | "org assistant update" => body = a["file"].clone(),
            _ => {}
        }
        if let Some(tag) = a["etag"].as_str() {
            call.if_match = Some(tag.to_owned())
        }
        if self.method != "DELETE" {
            call.body = Some(body)
        }
        Ok(call)
    }
}

impl Route {
    pub fn failure(&self, status: u16, code: &str, args: &Value, host: &str) -> Option<String> {
        if status == 501
            || (status == 404
                && matches!(code, "error" | "route.not_found" | "request.not_found" | ""))
        {
            return Some(
                "This server doesn't support that operation yet. Check its version.".into(),
            );
        }
        if status == 404 && code == "resource.not_found" {
            // The router uses this code for missing routes and hidden records.
            return Some(
                "Resource unavailable. An older server may not support this operation yet.".into(),
            );
        }
        if status != 403 && code != "auth.browser_session_required" {
            return None;
        }
        let host = host.trim_end_matches('/');
        if code == "auth.forbidden"
            && crate::access::access(self.tool) == Some(crate::access::Access::Everyday)
        {
            return Some(format!(
                "Check the sponsor's permissions and scopes. After every server enables RUNBOOK_ENABLE_V07_FORMATS=1, an organization owner can enable agent_everyday_actions at {host}/settings/organization?tab=security. Agents cannot reassign approvals or change another sponsor's comments."
            ));
        }
        let page = if let Some(id) = args["execution_id"].as_str() {
            format!("/x/{id}")
        } else if self.command.starts_with("token ") {
            "/settings".into()
        } else if self.command.starts_with("runner ") {
            "/runner".into()
        } else if self.command.starts_with("project member ") || self.command.starts_with("org ") {
            "/settings/organization".into()
        } else if let Some(p) = args["project"]
            .as_str()
            .filter(|p| ops::check_segment("project", p).is_ok())
        {
            format!("/p/{p}/settings")
        } else if self.command.starts_with("run ") || self.command.starts_with("step ") {
            "/home".into()
        } else {
            "/settings/organization".into()
        };
        let who = match self.command {
            "run record-result" | "function policy" => "a human project admin",
            "step reassign" | "run test" | "run test-check" | "run comment add"
            | "run comment edit" | "run comment delete" => "a person with access to this runbook",
            "token list" | "token revoke" => {
                "the token owner or an administrator with tokens:manage"
            }
            _ if [
                "org ",
                "invitation ",
                "user ",
                "team member ",
                "project member ",
            ]
            .iter()
            .any(|prefix| self.command.starts_with(prefix)) =>
            {
                "an organization owner or admin"
            }
            _ if self.command.starts_with("runner ") => "a runner administrator",
            _ => "a person with the required project permission",
        };
        Some(format!("Ask {who} to use the browser at {host}{page}."))
    }
}
