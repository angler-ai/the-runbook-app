//! Explicit policy, independent of the host's catalogue visibility.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Read,
    Confirm,
    Link,
}
pub fn mode(name: &str) -> Mode {
    classified(name).unwrap_or(Mode::Link)
}
fn classified(name: &str) -> Option<Mode> {
    use Mode::*;
    Some(match name {
        "diff_runbook_versions"
        | "fetch"
        | "get_agent_actions"
        | "get_archived_run"
        | "check_runbook_draft_test"
        | "get_execution"
        | "get_execution_report"
        | "get_function"
        | "get_function_policy"
        | "get_function_usage"
        | "get_git_proposal"
        | "get_git_review"
        | "get_git_review_item"
        | "get_git_status"
        | "get_identity"
        | "get_invocation_receipt"
        | "get_memory"
        | "get_next_steps"
        | "get_org_security"
        | "get_publish_policy"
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
        | "get_runner_environment"
        | "get_runner_group"
        | "get_runner_policy"
        | "get_runner_profile"
        | "get_runner_proposal"
        | "get_runner_provider"
        | "get_runner_setup_progress"
        | "get_runner_usage"
        | "get_skill"
        | "get_skill_file"
        | "get_step"
        | "get_step_logs"
        | "list_function_invocations"
        | "list_function_receipts"
        | "list_function_runs"
        | "list_function_versions"
        | "list_functions"
        | "list_git_reviews"
        | "list_memory_revisions"
        | "list_my_tasks"
        | "list_orgs"
        | "list_project_members"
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
        | "list_runner_environment_registries"
        | "list_runner_environments"
        | "list_runner_groups"
        | "list_runner_presets"
        | "list_runner_profiles"
        | "list_runner_project_mcp_tools"
        | "list_runner_proposals"
        | "list_runner_providers"
        | "list_schedules"
        | "list_skills"
        | "list_team_members"
        | "list_teams"
        | "list_users"
        | "org_analytics"
        | "preview_continuation"
        | "read_doc"
        | "runner_status"
        | "search"
        | "search_docs"
        | "search_executions"
        | "search_memory"
        | "validate_runbook" => Read,
        "add_project_member"
        | "add_team_member"
        | "append_log"
        | "cancel_execution"
        | "cancel_git_proposal"
        | "change_run_comment"
        | "change_schedule"
        | "claim_step"
        | "continue_execution"
        | "create_project"
        | "create_runner_agent"
        | "create_runner_group"
        | "create_runner_profile"
        | "create_runner_provider"
        | "create_team"
        | "create_user"
        | "delete_runner_agent"
        | "delete_runner_profile"
        | "delete_runner_provider"
        | "discover_runner_mcp_tools"
        | "heartbeat_step"
        | "label_runner_mcp_tools"
        | "pause_execution"
        | "pause_runner_agent"
        | "pin_runner_mcp_snapshot"
        | "propose_git_change"
        | "publish_runbook"
        | "push_function"
        | "push_skill"
        | "reassign_step"
        | "record_late_result"
        | "release_step"
        | "remove_project_member"
        | "remove_team_member"
        | "report_step"
        | "request_human"
        | "rerun_execution"
        | "resume_execution"
        | "save_memory"
        | "save_runbook_draft"
        | "send_execution_signal"
        | "set_runbook_archive"
        | "set_runner_agent_profiles"
        | "set_runner_group_projects"
        | "start_execution"
        | "sync_runbooks"
        | "test_runbook_draft"
        | "update_checklist"
        | "update_fields"
        | "update_memory"
        | "update_project"
        | "update_runner_agent"
        | "update_runner_group"
        | "update_runner_policy"
        | "update_runner_profile"
        | "update_runner_provider"
        | "update_user"
        | "withdraw_publish_proposal"
        | "withdraw_runner_proposal" => Confirm,
        "archive_runner_vault"
        | "clear_project_vars"
        | "connect_runner_credential"
        | "create_assistant_conversation"
        | "create_execution_credential"
        | "create_invitation"
        | "create_runner_bootstrap"
        | "create_runner_credential"
        | "create_runner_join"
        | "create_runner_mcp_server"
        | "create_runner_vault"
        | "create_slack_app"
        | "create_token"
        | "create_webhook"
        | "decide"
        | "delete_assistant_conversation"
        | "delete_project_var"
        | "delete_runner_group"
        | "delete_runner_credential"
        | "delete_runner_mcp_server"
        | "delete_slack_app"
        | "delete_webhook"
        | "detach_runbook"
        | "function_capacity"
        | "get_assistant_conversation"
        | "get_assistant_settings"
        | "get_assistant_usage"
        | "get_execution_evidence"
        | "get_project_slack"
        | "get_project_var"
        | "get_runner_credential"
        | "get_runner_mcp_server"
        | "get_runner_mcp_server_drift"
        | "get_runner_transcript"
        | "get_runner_vault_conflicts"
        | "get_slack_app"
        | "get_slack_manifest"
        | "get_trigger_policy"
        | "get_function_invocation"
        | "get_function_run"
        | "get_webhook"
        | "git_publish_policy"
        | "label_runner_credential"
        | "link_runner_vault"
        | "list_assistant_conversations"
        | "list_execution_evidence"
        | "list_invitations"
        | "list_project_vars"
        | "list_runner_credential_types"
        | "list_runner_credentials"
        | "list_runner_mcp_server_tools"
        | "list_runner_mcp_servers"
        | "list_runner_vaults"
        | "list_slack_apps"
        | "list_tokens"
        | "list_triggers"
        | "list_webhook_deliveries"
        | "list_webhooks"
        | "org_audit"
        | "preview_slack_manifest"
        | "redeliver_webhook"
        | "reject_runner_proposal"
        | "remove_project_slack"
        | "remove_trigger_secret"
        | "rename_runner_vault"
        | "replace_project_vars"
        | "resolve_function_receipt"
        | "revoke_execution_credential"
        | "revoke_invitation"
        | "revoke_runner_credential"
        | "revoke_token"
        | "rotate_trigger_secret"
        | "rotate_webhook_secret"
        | "set_project_var"
        | "set_runner_credential_policy"
        | "set_runner_vault_identity"
        | "set_trigger_policy"
        | "share_runner_credential"
        | "share_runner_vault"
        // It spends the same budget, and the assistant can read the page.
        | "summarize"
        | "test_function"
        | "test_project_slack"
        | "test_runner_credential"
        | "test_slack_app"
        | "test_webhook"
        | "unlink_runner_vault"
        | "update_assistant_settings"
        | "update_project_slack"
        | "update_runner_mcp_server"
        | "update_slack_app"
        | "update_webhook"
        | "user_offboarding"
        | "user_role" => Link,
        _ => return None,
    })
}
/// Keep web cards and MCP Apps on the same runbook projection.
pub fn runbook_graph(source: &str) -> Option<serde_json::Value> {
    crate::graph::project(source, &serde_json::Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_tool_has_an_explicit_policy() {
        for def in crate::tool_definitions() {
            let name = def["name"].as_str().unwrap();
            let mode = classified(name).unwrap_or_else(|| panic!("classify {name}"));
            if mode == Mode::Read {
                assert_eq!(def["annotations"]["readOnlyHint"], true, "{name}");
            }
            if [
                "secret",
                "credential",
                "token",
                "vault",
                "webhook",
                "bootstrap",
                "runner_join",
                "assistant_settings",
            ]
            .iter()
            .any(|s| name.contains(s))
                || matches!(name, "decide" | "reject_runner_proposal")
            {
                assert_eq!(mode, Mode::Link, "{name}");
            }
        }
        for name in [
            "get_function_run",
            "get_function_invocation",
            "get_webhook",
            "list_webhooks",
            "list_webhook_deliveries",
            "list_project_vars",
            "replace_project_vars",
        ] {
            assert_eq!(mode(name), Mode::Link, "{name}");
        }
        assert_eq!(mode("unknown"), Mode::Link);
        assert_eq!(mode("start_execution"), Mode::Confirm);
    }
}
