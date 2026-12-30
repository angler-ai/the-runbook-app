//! Catalog visibility is a client-side hint. The API still checks every
//! request against the live scopes, roles, project and review policy.
use crate::{
    backend::{AsyncBackend, Caller},
    ops,
    render::{Outcome, render},
    tools,
};
use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Any,
    Everyday,
    Organization,
    Account,
    Owner,
    Person,
    ProjectAdmin,
    RunnerAdmin,
    Browser,
    Private,
}

/// Explicit even for ordinary tools. An unclassified name is never advertised.
pub fn access(name: &str) -> Option<Access> {
    use Access::*;
    Some(match name {
        "list_invitations"
        | "create_invitation"
        | "revoke_invitation"
        | "create_user"
        | "update_user"
        | "add_team_member"
        | "remove_team_member"
        | "add_project_member"
        | "remove_project_member"
        | "list_slack_apps"
        | "get_slack_app"
        | "get_slack_manifest"
        | "preview_slack_manifest"
        | "update_slack_app"
        | "delete_slack_app"
        | "test_slack_app" => Organization,
        "list_tokens" | "revoke_token" => Account,
        "get_org_security" => Owner,
        "change_run_comment"
        | "reassign_step"
        | "test_runbook_draft"
        | "check_runbook_draft_test"
        | "create_project"
        | "create_team" => Everyday,
        "get_assistant_settings"
        | "update_assistant_settings"
        | "get_assistant_usage"
        | "list_assistant_conversations"
        | "create_assistant_conversation"
        | "get_assistant_conversation"
        | "delete_assistant_conversation"
        | "list_my_tasks"
        | "list_memory_revisions" => Person,
        "record_late_result" | "get_function_policy" | "get_publish_policy" => ProjectAdmin,
        "list_runner_vaults"
        | "create_runner_vault"
        | "rename_runner_vault"
        | "archive_runner_vault"
        | "link_runner_vault"
        | "share_runner_vault"
        | "unlink_runner_vault"
        | "discover_runner_mcp_tools"
        | "delete_runner_provider"
        | "delete_runner_profile"
        | "delete_runner_mcp_server"
        | "delete_runner_credential"
        | "test_runner_credential"
        | "reject_runner_proposal" => RunnerAdmin,
        "org_audit"
        | "git_publish_policy"
        | "user_role"
        | "user_offboarding"
        | "function_capacity"
        | "test_function"
        | "resolve_function_receipt"
        | "connect_runner_credential"
        | "delete_runner_group" => Browser,
        "set_runner_vault_identity"
        | "remove_trigger_secret"
        | "set_trigger_policy"
        | "create_token"
        | "create_webhook"
        | "rotate_webhook_secret"
        | "rotate_trigger_secret"
        | "create_slack_app"
        | "create_execution_credential"
        | "create_runner_bootstrap"
        | "create_runner_join"
        | "detach_runbook" => Private,
        "get_agent_actions"
        | "append_log"
        | "cancel_execution"
        | "cancel_git_proposal"
        | "change_schedule"
        | "claim_step"
        | "clear_project_vars"
        | "continue_execution"
        | "create_runner_agent"
        | "create_runner_credential"
        | "create_runner_group"
        | "create_runner_mcp_server"
        | "create_runner_profile"
        | "create_runner_provider"
        | "decide"
        | "delete_project_var"
        | "delete_runner_agent"
        | "delete_webhook"
        | "diff_runbook_versions"
        | "fetch"
        | "get_archived_run"
        | "get_execution"
        | "get_execution_evidence"
        | "get_execution_report"
        | "get_function"
        | "get_function_invocation"
        | "list_function_runs"
        | "get_function_run"
        | "get_function_usage"
        | "get_git_proposal"
        | "get_git_review"
        | "get_git_review_item"
        | "get_git_status"
        | "get_identity"
        | "get_invocation_receipt"
        | "get_memory"
        | "get_next_steps"
        | "get_project_slack"
        | "get_project_var"
        | "get_publish_proposal"
        | "get_rerun_form"
        | "get_run_document"
        | "get_run_form"
        | "get_runbook"
        | "get_runbook_metrics"
        | "get_runbook_source"
        | "get_runbook_version"
        | "get_runner_agent"
        | "get_runner_agent_activity"
        | "get_runner_config_policy"
        | "get_runner_credential"
        | "get_runner_environment"
        | "get_runner_group"
        | "get_runner_mcp_server"
        | "get_runner_mcp_server_drift"
        | "get_runner_policy"
        | "get_runner_profile"
        | "get_runner_proposal"
        | "get_runner_provider"
        | "get_runner_setup_progress"
        | "get_runner_transcript"
        | "get_runner_usage"
        | "get_runner_vault_conflicts"
        | "get_skill"
        | "get_skill_file"
        | "get_step"
        | "get_step_logs"
        | "get_trigger_policy"
        | "get_webhook"
        | "heartbeat_step"
        | "label_runner_credential"
        | "label_runner_mcp_tools"
        | "list_execution_evidence"
        | "list_function_invocations"
        | "list_function_receipts"
        | "list_function_versions"
        | "list_functions"
        | "list_git_reviews"
        | "list_orgs"
        | "list_project_members"
        | "list_project_vars"
        | "list_projects"
        | "list_publish_proposals"
        | "list_run_comments"
        | "list_runbook_archives"
        | "list_runbook_versions"
        | "list_runbooks"
        | "list_runner_agent_audit"
        | "list_runner_agent_tool_calls"
        | "list_runner_agent_versions"
        | "list_runner_agents"
        | "list_runner_audit"
        | "list_runner_budgets"
        | "list_runner_credential_types"
        | "list_runner_credentials"
        | "list_runner_environment_registries"
        | "list_runner_environments"
        | "list_runner_groups"
        | "list_runner_mcp_server_tools"
        | "list_runner_mcp_servers"
        | "list_runner_presets"
        | "list_runner_profiles"
        | "list_runner_project_mcp_tools"
        | "list_runner_proposals"
        | "list_runner_providers"
        | "list_schedules"
        | "list_skills"
        | "list_team_members"
        | "list_teams"
        | "list_triggers"
        | "list_users"
        | "list_webhook_deliveries"
        | "list_webhooks"
        | "org_analytics"
        | "pause_execution"
        | "pause_runner_agent"
        | "pin_runner_mcp_snapshot"
        | "preview_continuation"
        | "propose_git_change"
        | "publish_runbook"
        | "push_function"
        | "push_skill"
        | "read_doc"
        | "redeliver_webhook"
        | "release_step"
        | "remove_project_slack"
        | "replace_project_vars"
        | "report_step"
        | "request_human"
        | "rerun_execution"
        | "resume_execution"
        | "revoke_execution_credential"
        | "revoke_runner_credential"
        | "runner_status"
        | "save_memory"
        | "save_runbook_draft"
        | "search"
        | "search_docs"
        | "search_executions"
        | "search_memory"
        | "send_execution_signal"
        | "set_project_var"
        | "set_runbook_archive"
        | "set_runner_agent_profiles"
        | "set_runner_credential_policy"
        | "set_runner_group_projects"
        | "share_runner_credential"
        | "start_execution"
        | "summarize"
        | "sync_runbooks"
        | "test_project_slack"
        | "test_webhook"
        | "update_checklist"
        | "update_fields"
        | "update_memory"
        | "update_project"
        | "update_project_slack"
        | "update_runner_agent"
        | "update_runner_group"
        | "update_runner_mcp_server"
        | "update_runner_policy"
        | "update_runner_profile"
        | "update_runner_provider"
        | "update_webhook"
        | "validate_runbook"
        | "withdraw_publish_proposal"
        | "withdraw_runner_proposal" => Any,
        _ => return None,
    })
}

fn allowed(policy: Access, caller: Caller) -> bool {
    caller == Caller::Human
        || policy == Access::Any
        || (policy == Access::Everyday && caller == Caller::AgentEveryday)
}

pub fn catalog(caller: Caller) -> Vec<Value> {
    let mut defs = crate::tool_definitions();
    defs.retain_mut(|def| {
        let Some(name) = def["name"].as_str() else {
            return false;
        };
        let Some(policy) = access(name) else {
            return false;
        };
        if caller == Caller::Human {
            return true;
        }
        if !allowed(policy, caller)
            || (caller == Caller::Unknown && tools::control::restricted(name))
        {
            return false;
        }
        // Rename and default-agent edits use project:admin. Archive/restore
        // separately require an organization administrator acting as a person.
        if name == "update_project" {
            def["inputSchema"]["properties"]
                .as_object_mut()
                .unwrap()
                .remove("archived");
            def["description"] = json!(
                "Rename a project or change its default runner agent. Requires project:admin."
            );
        }
        true
    });
    defs
}

fn denied<B: AsyncBackend + ?Sized>(b: &mut B, policy: Access, name: &str, args: &Value) -> Value {
    use Access::*;
    let project = args["project"]
        .as_str()
        .and_then(|p| ops::check_segment("project", p).ok());
    let run = args["execution_id"]
        .as_str()
        .and_then(|p| ops::check_segment("execution_id", p).ok());
    let (who, page) = match policy {
        Everyday => (
            "an organization owner to enable agent_everyday_actions",
            "/settings/organization?tab=security".into(),
        ),
        Organization => (
            "an organization owner or admin",
            "/settings/organization".into(),
        ),
        Owner => ("an organization owner", "/settings/organization".into()),
        Account => (
            "the token owner or administrator with tokens:manage",
            "/settings".into(),
        ),
        Browser | RunnerAdmin => (
            "a runner administrator",
            "/settings/organization/runner".into(),
        ),
        ProjectAdmin => (
            "a human project admin",
            project.map_or_else(|| "/home".into(), |p| format!("/p/{p}/settings")),
        ),
        Person => (
            "a person with access",
            run.map_or_else(|| "/home".into(), |id| format!("/x/{id}")),
        ),
        Any | Private => ("a person with a non-execution credential", "/home".into()),
    };
    let page = format!(
        "{}{page}",
        b.web_origin().unwrap_or_default().trim_end_matches('/')
    );
    let hint = if policy == Everyday {
        format!(
            "Everyday actions require RUNBOOK_ENABLE_V07_FORMATS=1 on every server. Ask {who} in the browser at {page}. The sponsor's role and credential scopes still apply."
        )
    } else {
        format!("Ask {who} to use the browser at {page}.")
    };
    let mut result=Outcome::new(json!({
        "error":{"code":"auth.forbidden","message":format!("{name} is unavailable to this credential.")},
        "page":page,
    })).next(json!("request_human"),hint);
    result.is_error = true;
    render(b, result)
}

/// Check calls as well as tools/list. A client may use a cached catalog or
/// invoke a tool by name without ever requesting the catalog.
pub(crate) async fn refusal<B: AsyncBackend + ?Sized>(
    b: &mut B,
    name: &str,
    args: &Value,
) -> Option<Value> {
    let mut policy = access(name)?;
    if name == "delete_runner_group" {
        return Some(denied(b, Access::Browser, name, args));
    }
    if name == "update_project" && args.get("archived").is_some() {
        policy = Access::Organization;
    }
    let restricted = tools::control::restricted(name);
    if !restricted && policy == Access::Any {
        return None;
    }
    let caller = if policy == Access::Everyday {
        b.live_caller().await
    } else {
        b.caller().await
    };
    if caller == Caller::Unknown && restricted {
        return Some(denied(b, policy, name, args));
    }
    if !allowed(policy, caller) && !tools::control::is_handoff(name) {
        return Some(denied(b, policy, name, args));
    }
    None
}

#[test]
fn every_tool_declares_its_caller() {
    for def in crate::tool_definitions() {
        let name = def["name"].as_str().unwrap();
        assert!(
            access(name).is_some(),
            "missing caller declaration for {name}"
        );
    }
}
