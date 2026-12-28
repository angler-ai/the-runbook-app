//! SLACK1 stage 2: `POST /v1/slack/interactions` as the hosts hand it over.
#[path = "support/fake_backends.rs"]
mod fake_backends;
use fake_backends::{Fake, router, run};
use runbook_api::http::{Headers, decode};
use runbook_core::slack::SlackApp;
use serde_json::{Value, json};

const SECRET: &str = "signing-secret";

fn app() -> SlackApp {
    SlackApp {
        bot_token: "xoxb-test".into(),
        signing_secret: SECRET.into(),
        default_channel: None,
    }
}

/// Slack's form body around `payload`, signed at `ts` with `secret`.
fn slack_request(payload: &Value, ts: &str, secret: &str) -> runbook_api::Request {
    let raw = format!("payload={}", url_encode(&payload.to_string()));
    let mac = runbook_core::webhooks::hmac_sha256(
        secret.as_bytes(),
        &[b"v0:", ts.as_bytes(), b":", raw.as_bytes()],
    );
    let signature = format!(
        "v0={}",
        mac.iter().map(|b| format!("{b:02x}")).collect::<String>()
    );
    let mut headers = Headers::new();
    headers.push("content-type", "application/x-www-form-urlencoded");
    headers.push("x-slack-request-timestamp", ts);
    headers.push("x-slack-signature", signature);
    decode(
        "POST",
        "/v1/slack/interactions",
        None,
        &headers,
        raw.as_bytes(),
        None,
        "req_test",
        "00000000000000000000000001".into(),
    )
    .expect("Slack's form body decodes")
}

fn url_encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

fn click(option: &str) -> Value {
    json!({
        "type": "block_actions",
        "user": {"id": "U0SLACK1", "team_id": "T1"},
        "response_url": "https://hooks.slack.com/actions/T1/1/abc",
        "actions": [{
            "action_id": format!("runbook.decide.{option}"),
            "action_ts": "1.0",
            "value": json!({
                "org": format!("org_{:026}", 1),
                "sr": format!("sr_{:026}", 9),
                "option": option,
            }).to_string(),
        }],
    })
}

#[test]
fn without_a_slack_app_the_endpoint_does_not_exist() {
    let r = router(false);
    let response = run(r.handle(slack_request(&click("yes"), "1", SECRET)));
    assert_eq!(response.status, 404);
}

#[test]
fn a_bad_or_stale_signature_is_refused() {
    let r = router(false);
    r.backends.slack.borrow_mut().app = Some(app());
    let forged = run(r.handle(slack_request(&click("yes"), "1", "not-the-secret")));
    assert_eq!(forged.status, 401);
    assert_eq!(forged.body["code"], "slack.invalid_signature");
    // Fake clock: 1 s. Six minutes earlier is too old.
    let stale = run(r.handle(slack_request(&click("yes"), "-359", SECRET)));
    assert_eq!(stale.status, 401);
    assert!(r.backends.slack.borrow().replies.is_empty());
}

#[test]
fn other_interactions_are_acknowledged_and_ignored() {
    let r = router(false);
    r.backends.slack.borrow_mut().app = Some(app());
    let other = json!({"type": "view_submission", "user": {"id": "U1"}});
    let response = run(r.handle(slack_request(&other, "1", SECRET)));
    assert_eq!(response.status, 200);
    assert!(r.backends.slack.borrow().replies.is_empty());
}

#[test]
fn a_click_from_someone_without_an_account_gets_an_ephemeral_reply() {
    let r = router(false);
    let fake: &Fake = &r.backends;
    run(fake.seed());
    {
        let mut slack = fake.slack.borrow_mut();
        slack.app = Some(app());
        slack.users_info =
            Some(json!({"ok": true, "user": {"profile": {"email": "nobody@example.test"}}}));
    }
    let response = run(r.handle(slack_request(&click("yes"), "1", SECRET)));
    assert_eq!(response.status, 200);
    let replies = &fake.slack.borrow().replies;
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].0, "https://hooks.slack.com/actions/T1/1/abc");
    assert_eq!(replies[0].1["response_type"], "ephemeral");
    assert!(
        replies[0].1["text"]
            .as_str()
            .unwrap()
            .contains("No Runbook account signs in with your Slack email"),
        "{:?}",
        replies[0].1
    );
}

#[test]
fn slack_does_not_share_the_email_without_the_scope() {
    let r = router(false);
    r.backends.slack.borrow_mut().app = Some(app());
    r.backends.slack.borrow_mut().users_info = Some(json!({"ok": true, "user": {"profile": {}}}));
    let response = run(r.handle(slack_request(&click("no"), "1", SECRET)));
    assert_eq!(response.status, 200);
    let text = r.backends.slack.borrow().replies[0].1["text"].clone();
    assert!(
        text.as_str().unwrap().contains("users:read.email"),
        "{text}"
    );
}

/// The single ephemeral reply's text.
fn only_reply(fake: &Fake) -> String {
    let replies = &fake.slack.borrow().replies;
    assert_eq!(replies.len(), 1, "{replies:?}");
    replies[0].1["text"].as_str().unwrap().to_owned()
}

#[test]
fn a_click_from_another_workspace_is_refused() {
    let r = router(false);
    let fake: &Fake = &r.backends;
    run(fake.seed());
    {
        let mut slack = fake.slack.borrow_mut();
        slack.app = Some(app());
        slack.users_info =
            Some(json!({"ok": true, "user": {"profile": {"email": "nobody@example.test"}}}));
    }
    let mut payload = click("yes");
    payload["user"]["team_id"] = json!("T2");
    let response = run(r.handle(slack_request(&payload, "1", SECRET)));
    assert_eq!(response.status, 200);
    assert!(
        only_reply(fake).contains("not the one The Runbook is connected to"),
        "{}",
        only_reply(fake)
    );

    // No team at all is refused too.
    fake.slack.borrow_mut().replies.clear();
    let mut payload = click("yes");
    payload["user"].as_object_mut().unwrap().remove("team_id");
    run(r.handle(slack_request(&payload, "1", SECRET)));
    assert!(only_reply(fake).contains("not the one The Runbook is connected to"));
}

#[test]
fn a_stranger_from_a_shared_channel_is_refused() {
    let r = router(false);
    let fake: &Fake = &r.backends;
    run(fake.seed());
    {
        let mut slack = fake.slack.borrow_mut();
        slack.app = Some(app());
        slack.users_info = Some(json!({"ok": true, "user": {
            "is_stranger": true,
            "profile": {"email": "nobody@example.test"},
        }}));
    }
    let response = run(r.handle(slack_request(&click("yes"), "1", SECRET)));
    assert_eq!(response.status, 200);
    assert!(
        only_reply(fake).contains("not the one The Runbook is connected to"),
        "{}",
        only_reply(fake)
    );
}

// The organization's Slack setting, MFA, and the vote's
// recorded auth method, against a real gated run in the memory stores.

const SAFE: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
    metadata: {id: gate-check, title: Gate check}\n\
    spec:\n  steps:\n    \
    - id: gate\n      approval: {prompt: \"Go?\", options: [keep], approvers: {teams: [oncall]}, min: 1}\n    \
    - id: after\n      title: After\n";
const DESTRUCTIVE: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
    metadata: {id: gate-check, title: Gate check}\n\
    spec:\n  steps:\n    \
    - id: gate\n      approval: {prompt: \"Go?\", options: [keep], approvers: {teams: [oncall]}, min: 1}\n    \
    - id: deploy\n      title: Deploy\n      destructive: true\n";

fn ready<T>(f: impl std::future::Future<Output = T>) -> T {
    run(f)
}
fn id<T: std::str::FromStr>(prefix: &str, n: u8) -> T
where
    T::Err: std::fmt::Debug,
{
    format!("{prefix}_{n:026}").parse().unwrap()
}
fn scope() -> runbook_core::catalog::TenantScope {
    runbook_core::catalog::TenantScope {
        org_id: id("org", 1),
        project_id: id("prj", 1),
    }
}

/// The seeded owner (Slack email `owner@example.test`) is the one approver
/// of a running gate; returns the router, the owner's token and the gate's
/// step run.
/// (The fake store's own projection is `exe_…1`; this run is `exe_…2`.)
fn gated(source: &str) -> (runbook_api::router::Router<Fake>, String, String) {
    use runbook_core::{
        actor::begin_actor,
        catalog::{CatalogStore, RunbookOrigin, RunbookRecord},
        directory::{DirectoryCommit, DirectoryMutation, DirectoryStore, TeamRecord},
        publish::{prepare, publish_draft},
        start::{StartCommand, StartStore, activate, prepare_start_commit},
        work_queue::WorkQueue,
    };
    let r = router(false);
    let fake: &Fake = &r.backends;
    let owner = run(fake.seed());
    {
        let mut slack = fake.slack.borrow_mut();
        slack.app = Some(app());
        slack.users_info =
            Some(json!({"ok": true, "user": {"profile": {"email": "owner@example.test"}}}));
    }
    let team: runbook_model::TeamId = id("team", 1);
    ready(fake.directory.commit(DirectoryCommit {
        org_id: id("org", 1),
        expected_revision: 1,
        mutations: vec![
            DirectoryMutation::CreateTeam(TeamRecord {
                id: team.clone(),
                org_id: id("org", 1),
                slug: "oncall".into(),
                title: "Oncall".into(),
            }),
            DirectoryMutation::AddTeamMember {
                team_id: team.clone(),
                user_id: id("usr", 1),
            },
            DirectoryMutation::BindVerifiedEmail {
                user_id: id("usr", 1),
                email: "owner@example.test".into(),
            },
        ],
    }))
    .unwrap();
    let store = fake.store.scoped(scope());
    let rb: runbook_model::RunbookId = id("rb", 1);
    ready(store.create_runbook(
        RunbookRecord {
            runbook_id: rb.clone(),
            slug: "gate-check".into(),
            origin: RunbookOrigin::Ui,
            archived: false,
        },
        source.into(),
    ))
    .unwrap();
    let context = runbook_spec::CompileContext {
        teams: [("oncall".into(), team)].into(),
        ..Default::default()
    };
    let prepared = prepare("gate-check", source, &context, id("rbv", 1)).unwrap();
    ready(publish_draft(&store, &store, &rb, 1, prepared)).unwrap();
    let command = StartCommand {
        execution_id: id("exe", 2),
        runbook_id: rb,
        version: None,
        inputs: Default::default(),
        fields: Default::default(),
        project_vars: Default::default(),
        title: None,
        tags: vec![],
        url: String::new(),
        created_by: "owner".into(),
        limits: Default::default(),
        idempotency_key: "k1".into(),
        principal: "user:owner".into(),
        request_hash: [1; 32],
    };
    let commit = ready(prepare_start_commit(&store, &store, &command)).unwrap();
    ready(store.commit_start(commit)).unwrap();
    let claim = ready(store.claim_due(1, 60_000)).unwrap().remove(0);
    ready(activate(&store, &fake.directory, scope(), &claim)).unwrap();
    let work = ready(begin_actor(&store, &fake.directory, scope(), &id("exe", 2))).unwrap();
    let gate = work
        .runtime
        .state
        .steps
        .iter()
        .find(|s| s.step_id == "gate")
        .and_then(|s| s.id.clone())
        .unwrap()
        .to_string();
    (r, owner, gate)
}

fn click_gate(gate: &str) -> Value {
    let mut payload = click("keep");
    payload["actions"][0]["value"] =
        json!(json!({"org": format!("org_{:026}", 1), "sr": gate, "option": "keep"}).to_string());
    payload
}

/// The votes recorded on the gate, as their stored credential references.
fn votes(fake: &Fake) -> Vec<String> {
    let work = run(runbook_core::actor::begin_actor(
        &fake.store.scoped(scope()),
        &fake.directory,
        scope(),
        &id("exe", 2),
    ))
    .unwrap();
    work.runtime
        .state
        .steps
        .iter()
        .filter_map(|s| s.approval.as_ref())
        .flat_map(|a| a.votes.iter().map(|v| v.vote.credential_ref.clone()))
        .collect()
}

fn set_slack(fake: &Fake, slack_decisions: SlackDecisions, require_mfa: MfaRequirement) {
    use runbook_core::directory::{DirectoryCommit, DirectoryMutation, DirectoryStore};
    let revision = run(fake.directory.snapshot(&id("org", 1)))
        .unwrap()
        .revision;
    run(fake.directory.commit(DirectoryCommit {
        org_id: id("org", 1),
        expected_revision: revision,
        mutations: vec![DirectoryMutation::SetOrgSecurity {
            policy: OrgSecurity {
                slack_decisions,
                require_mfa,
                ..OrgSecurity::default()
            },
            actor: id("usr", 1),
            occurred_at_ms: 1,
        }],
    }))
    .unwrap();
}

use runbook_core::auth_links::AuthLinkStore as _;
use runbook_core::directory::{MfaRequirement, OrgSecurity, SlackDecisions};

#[test]
fn a_slack_vote_records_that_it_was_cast_in_slack() {
    let (r, _, gate) = gated(SAFE);
    let response = run(r.handle(slack_request(&click_gate(&gate), "1", SECRET)));
    assert_eq!(response.status, 200);
    assert_eq!(only_reply(&r.backends), "Your vote (keep) is recorded.");
    let votes = votes(&r.backends);
    assert_eq!(votes.len(), 1, "{votes:?}");
    assert_eq!(
        runbook_model::VoteAuthMethod::from_credential_ref(&votes[0]),
        Some(runbook_model::VoteAuthMethod::Slack),
        "{votes:?}"
    );
}

#[test]
fn a_token_vote_records_the_token_method() {
    let (r, owner, gate) = gated(SAFE);
    let mut vote = fake_backends::request(
        "POST",
        &format!("/v1/step-runs/{gate}/decisions"),
        Some(&owner),
        json!({"option": "keep"}),
    );
    vote.idempotency_key = Some("vote-1".into());
    let response = run(r.handle(vote));
    assert_eq!(response.status, 200, "{}", response.body);
    assert_eq!(response.body["auth_method"], "token", "{}", response.body);
    assert!(votes(&r.backends)[0].starts_with("token:tok_"));
}

#[test]
fn slack_decisions_off_refuses_every_vote_with_a_link() {
    let (r, _, gate) = gated(SAFE);
    set_slack(&r.backends, SlackDecisions::None, MfaRequirement::Off);
    run(r.handle(slack_request(&click_gate(&gate), "1", SECRET)));
    let text = only_reply(&r.backends);
    assert!(text.contains("not in Slack"), "{text}");
    assert!(
        text.contains(&format!("/x/exe_{:026}|Open the run>", 2)),
        "{text}"
    );
    assert!(votes(&r.backends).is_empty());
}

#[test]
fn a_destructive_approval_needs_the_all_setting() {
    let (r, _, gate) = gated(DESTRUCTIVE);
    run(r.handle(slack_request(&click_gate(&gate), "1", SECRET)));
    assert!(only_reply(&r.backends).contains("requires verification in The Runbook"));
    assert!(votes(&r.backends).is_empty());

    r.backends.slack.borrow_mut().replies.clear();
    set_slack(&r.backends, SlackDecisions::All, MfaRequirement::Off);
    // The sign-in service says the person has no factor.
    r.backends.apps.borrow_mut().1 = Some(json!({"enrolled": false}));
    run(r.handle(slack_request(&click_gate(&gate), "1", SECRET)));
    assert_eq!(only_reply(&r.backends), "Your vote (keep) is recorded.");
    assert_eq!(votes(&r.backends).len(), 1);
}

#[test]
fn the_all_setting_still_sends_mfa_decisions_to_the_app() {
    // The organization requires MFA of the owner's role.
    let (r, _, gate) = gated(DESTRUCTIVE);
    set_slack(&r.backends, SlackDecisions::All, MfaRequirement::Admins);
    run(r.handle(slack_request(&click_gate(&gate), "1", SECRET)));
    assert!(only_reply(&r.backends).contains("requires verification in The Runbook"));
    assert!(votes(&r.backends).is_empty());

    // The person enrolled a factor themselves.
    let (r, _, gate) = gated(DESTRUCTIVE);
    set_slack(&r.backends, SlackDecisions::All, MfaRequirement::Off);
    run(r.backends.directory.link_identity(
        &id("org", 1),
        runbook_core::auth_links::LinkRequest {
            auth_user_id: "ba_1".into(),
            verified_email: "owner@example.test".into(),
            user_id: id("usr", 1),
            name: "Owner".into(),
            invitation: None,
            now_ms: 1,
        },
    ))
    .unwrap();
    r.backends.apps.borrow_mut().1 = Some(json!({"enrolled": true}));
    run(r.handle(slack_request(&click_gate(&gate), "1", SECRET)));
    assert!(only_reply(&r.backends).contains("requires verification in The Runbook"));

    // MFA policy doesn't stop a non-destructive approval.
    let (r, _, gate) = gated(SAFE);
    set_slack(
        &r.backends,
        SlackDecisions::NonDestructive,
        MfaRequirement::Everyone,
    );
    run(r.handle(slack_request(&click_gate(&gate), "1", SECRET)));
    assert_eq!(only_reply(&r.backends), "Your vote (keep) is recorded.");
}

#[test]
fn shared_interactivity_url_is_bound_to_the_right_app() {
    let r = router(false);
    let b = &r.backends;
    let owner = run(b.seed());
    b.sealing.set(true);
    b.slack.borrow_mut().app = Some(app());
    b.slack.borrow_mut().users_info = Some(json!({"user":{"profile":{}}}));
    let mut req = fake_backends::request(
        "POST",
        "/v1/orgs/org_00000000000000000000000001/slack-apps",
        Some(&owner),
        json!({"name":"Help","slug":"help","api_app_id":"A1","bot_token":"xoxb-org","signing_secret":SECRET}),
    );
    req.credential = Some(runbook_api::Credential::Session(
        fake_backends::owner_browser(b),
    ));
    let saved = run(r.handle(req));
    let id = saved.body["id"].as_str().unwrap();
    let send = |payload: &Value, secret: &str| {
        let mut req = slack_request(payload, "1", secret);
        req.path = format!("/v1/slack/apps/{id}/interactions");
        run(r.handle(req)).status
    };
    let mut payload = click("yes");
    payload["team"] = json!({"id":"T1"});
    payload["api_app_id"] = json!("A1");
    assert_eq!(send(&payload, "forged"), 401);
    assert_eq!(send(&payload, SECRET), 200);
    assert!(only_reply(b).contains("users:read.email"));
    b.slack.borrow_mut().replies.clear();
    payload["api_app_id"] = json!("A2");
    assert_eq!(send(&payload, SECRET), 401);
    b.slack.borrow_mut().saved[0].0.api_app_id = "A2".into();
    assert_eq!(send(&payload, SECRET), 401);
    payload["actions"][0]["action_id"] = json!("runbook.slack.decide.yes");
    assert_eq!(send(&payload, SECRET), 200);
    assert!(only_reply(b).contains("users:read.email"));
    payload["actions"][0]["value"] = json!(
        json!({"org":format!("org_{:026}",2),"sr":format!("sr_{:026}",9),"option":"yes"})
            .to_string()
    );
    assert_eq!(send(&payload, SECRET), 401);
    payload["actions"][0] = json!({"action_id":"runbook.slack.up","value":format!("exe_{:026}",1)});
    payload["channel"] = json!({"id":"C1"});
    payload["user"]["team_id"] = json!("T2");
    assert_eq!(send(&payload, SECRET), 401);
    payload["user"]["team_id"] = json!("T1");
    assert_eq!(send(&payload, SECRET), 200);
}
