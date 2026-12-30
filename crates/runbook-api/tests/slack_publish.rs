#[path = "support/fake_backends.rs"]
mod fake_backends;
use fake_backends::{Fake, request, run};
use runbook_api::{
    authoring::{AuthoringLimits, AuthoringService},
    backends::Backends,
};
use runbook_core::authoring::SlackAppIssue;
use runbook_core::catalog::{CatalogStore, RunbookOrigin, RunbookRecord};
use runbook_core::directory::OrgRole;
use serde_json::json;

const SLACK: &str = "metadata: {id: help}
spec:
  triggers: {slack: [{id: ask, app: help, on: [mention], reply: ok}]}
  steps: [{id: start, title: Start}]
";

fn publish_source(enabled: bool, source: &str) -> runbook_api::problem::Response {
    publish_with_issue(enabled, source, None, OrgRole::Owner)
}

fn publish_with_issue(
    enabled: bool,
    source: &str,
    issue: Option<SlackAppIssue>,
    role: OrgRole,
) -> runbook_api::problem::Response {
    let f = Fake::new();
    f.slack.borrow_mut().issue = issue;
    let owner = run(f.seed_as(role));
    let id = format!("rb_{:026}", 7);
    let draft = run(f.store.create_runbook(
        RunbookRecord {
            runbook_id: id.parse().unwrap(),
            slug: "help".into(),
            origin: RunbookOrigin::Ui,
            archived: false,
        },
        source.into(),
    ))
    .unwrap();
    f.slack.borrow_mut().used_by = vec![
        (format!("prj_{:026}", 1).parse().unwrap(), "visible".into()),
        (
            format!("prj_{:026}", 2).parse().unwrap(),
            "confidential".into(),
        ),
    ];
    let api = AuthoringService::new(
        f.directory.clone(),
        f.credentials.clone(),
        f.authoring(),
        AuthoringLimits {
            v07_formats: enabled,
            ..Default::default()
        },
    );
    let mut r = request(
        "POST",
        &format!("/v1/runbooks/{id}/versions"),
        Some(&owner),
        json!({}),
    );
    r.if_match = Some(runbook_core::authoring::draft_etag(&draft));
    r.idempotency_key = Some("publish".into());
    run(api.handle(r))
}

#[test]
fn slack_publish_names_the_cause_and_hides_other_projects_apps() {
    let hidden = "was not found or is not available to this project";
    for (issue, admin, member) in [
        (SlackAppIssue::Unavailable, "does not exist", hidden),
        (
            SlackAppIssue::ProjectNotAllowed,
            "does not allow this project",
            hidden,
        ),
        (SlackAppIssue::Disabled, "is disabled", "is disabled"),
        (
            SlackAppIssue::FollowUpsOff,
            "has follow-ups turned off",
            "has follow-ups turned off",
        ),
    ] {
        for (role, message) in [(OrgRole::Admin, admin), (OrgRole::Member, member)] {
            let result = publish_with_issue(true, SLACK, Some(issue), role);
            assert_eq!(result.status, 409);
            assert_eq!(result.body["code"], "slack_app.unavailable");
            assert_eq!(
                result.body["detail"],
                format!("Slack app help {message} (trigger ask).")
            );
            assert!(!format!("{result:?}").contains("confidential"));
        }
    }
}

#[test]
fn a_skill_path_outside_the_project_is_refused_by_validate_and_publish() {
    let source = "metadata: {id: help}
spec:
  skills: {check: ../other/skills/x}
  steps: [{id: start, title: Start}]
";
    let publish = publish_source(true, source);
    assert_eq!(publish.status, 422, "{}", publish.body);
    assert_eq!(publish.body["code"], "spec.skill_path");
    let f = Fake::new();
    let owner = run(f.seed());
    let api = AuthoringService::new(
        f.directory.clone(),
        f.credentials.clone(),
        f.authoring(),
        AuthoringLimits::default(),
    );
    let validate = run(api.handle(request(
        "POST",
        "/v1/validate",
        Some(&owner),
        json!({"source": source}),
    )));
    assert_eq!(validate.status, 200, "{}", validate.body);
    for found in [&publish.body["errors"][0], &validate.body["diagnostics"][0]] {
        assert_eq!(found["path"], "/spec/skills/check");
        assert_eq!(found["line"], 3);
        assert!(
            found["message"]
                .as_str()
                .unwrap()
                .contains("../other/skills/x")
        );
    }
}

#[test]
fn older_hosts_cannot_publish_slack() {
    let result = publish_source(false, SLACK);
    assert_eq!(
        result.body["code"], "spec.slack_disabled",
        "{}",
        result.body
    );
}

#[test]
fn overlap_names_only_readable_runbooks() {
    let result = publish_source(true, SLACK);
    assert_eq!(result.status, 409, "{}", result.body);
    assert_eq!(result.body["code"], "slack_trigger.overlap");
    assert_eq!(result.body["runbooks"], json!(["visible"]));
    assert!(!format!("{result:?}").contains("confidential"));
}

#[test]
fn older_hosts_cannot_publish_metrics() {
    assert_eq!(
        publish_source(false, "metadata: {id: help}\nspec: {steps: [{id: start, title: Start, outputs: {x: {type: number, metric: true}}}]}").body["code"],
        "spec.metric_disabled"
    );
}

#[test]
fn advertises_the_publication_gate_to_the_builder() {
    let mut router = fake_backends::router(false);
    for enabled in [false, true] {
        router.config.authoring.v07_formats = enabled;
        let meta = run(router.handle(request("GET", "/v1/meta", None, json!(null))));
        assert_eq!(meta.body["capabilities"]["v07_formats"], enabled);
    }
}

#[test]
fn older_hosts_reject_even_an_empty_slack_key() {
    assert_eq!(
        publish_source(false, "metadata: {id: help}\nspec: {triggers: {slack: []}, steps: [{id: start, title: Start}]}").body["code"],
        "spec.slack_disabled"
    );
}
