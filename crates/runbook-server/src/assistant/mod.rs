//! A turn leaves the ordinary request queue immediately after admission.
//! Only the HTTP transport can install the stream and its session cookie.
mod edits;
mod facts;
mod guides;
mod history;
mod links;
mod runner;
mod steps;
mod subjects;
mod summary;
mod tools;
mod turn;
use crate::backends::PostgresBackends;
use runbook_api::{
    Credential, Request, ResolvedSession,
    backends::Backends,
    problem::Response,
    router::{Router, RouterConfig},
};
use runbook_core::{
    credentials::{ActorKind, CredentialPrincipal, Scope},
    directory::{DirectoryStore, OrgRole},
    directory_operations::DirectoryOperations,
};
use runbook_model::{analytics_api::AnalyticsQuery, assistant_api::*};
use runbook_store_postgres::assistant::{self, Admission, Store, Turn};
use runner::Endpoint;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::mpsc;

pub type Frames = mpsc::Sender<ResultFrame>;
type ResultFrame = std::result::Result<Vec<u8>, std::io::Error>;
#[derive(Clone)]
pub struct Stream {
    pub tx: Frames,
    pub shutdown: tokio::sync::watch::Receiver<bool>,
    pub cookie: Option<String>,
    pub permits: std::sync::Arc<tokio::sync::Semaphore>,
}
tokio::task_local! {pub static STREAM:Stream;}
#[derive(Clone, Copy, Debug)]
struct Error(u16, &'static str);
impl From<runbook_core::StoreError> for Error {
    fn from(_: runbook_core::StoreError) -> Self {
        UNAVAILABLE
    }
}
type Result<T> = std::result::Result<T, Error>;
const UNAVAILABLE: Error = Error(503, "storage.unavailable");
const INVALID: Error = Error(422, "request.invalid");
const MISSING: Error = Error(404, "resource.not_found");
const DENIED: Error = Error(403, "auth.forbidden");
const MODEL: Error = Error(502, "assistant.model_failed");
const BUSY: Error = Error(409, "assistant.busy");
const PROFILE: Error = Error(422, "assistant.profile_unavailable");
fn uuid() -> Result<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| UNAVAILABLE)?;
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let s = format!("{:032x}", u128::from_be_bytes(b));
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    ))
}
async fn emit(tx: &Frames, event: &str, data: Value) -> Result<()> {
    let bytes = format!("event: {event}\ndata: {data}\n\n").into_bytes();
    tx.send(Ok(bytes)).await.map_err(|_| UNAVAILABLE)
}

pub async fn handle(b: &PostgresBackends, config: RouterConfig, r: Request) -> Response {
    let id = r.request_id.clone();
    dispatch(b, config, r)
        .await
        .unwrap_or_else(|Error(status, code)| Response::error(status, code, &id))
}
async fn dispatch(b: &PostgresBackends, config: RouterConfig, r: Request) -> Result<Response> {
    let id = &r.request_id;
    let (route, params) = ROUTES
        .iter()
        .filter(|a| a.method == r.method)
        .find_map(|a| runbook_api::directory::match_path(a.path, &r.path).map(|p| (a, p)))
        .ok_or(MISSING)?;
    let summaries = route.path == SUMMARIES;
    let caller = r.credential_record(&b.credentials()).await.map_err(|e| {
        let (s, c) = e.status();
        Error(s, c)
    })?;
    if params["org"] != caller.org_id.as_str() {
        return Err(MISSING);
    }
    let CredentialPrincipal::User { user_id, actor } = &caller.principal else {
        return Err(DENIED);
    };
    // A summary only reads, so a person's own agent can ask for one.
    if !summaries && !matches!(actor, ActorKind::Human) {
        return Err(DENIED);
    }
    let directory = b.directory();
    let snapshot = directory
        .snapshot(&caller.org_id)
        .await
        .map_err(|_| UNAVAILABLE)?;
    let now = directory.current_time_ms().await.map_err(|_| UNAVAILABLE)?;
    if !r.is_browser_session()
        && (!summaries && caller.projects.is_some()
            || !caller.scopes.contains(&if summaries {
                Scope::ExecutionsRead
            } else if r.method == "PUT" {
                Scope::ProjectAdmin
            } else if matches!(route.method, "POST" | "DELETE") {
                Scope::ExecutionsAct
            } else {
                Scope::ExecutionsRead
            })
            || caller.validate().is_err()
            || caller.revoked_at.is_some()
            || caller.expires_at.is_some_and(|t| t <= now))
    {
        return Err(DENIED);
    }
    let user = snapshot
        .users
        .get(user_id)
        .filter(|u| u.active)
        .ok_or(DENIED)?;
    let admin = matches!(user.role, OrgRole::Admin | OrgRole::Owner);
    let mut store = Store {
        config: b.config.clone(),
        org: caller.org_id.to_string(),
        user: user_id.to_string(),
        id: params.get("id").cloned().unwrap_or_default(),
    };
    let cfg = store.settings().await?;
    let mut settings = cfg.settings;
    if summaries {
        let caller = summary::Caller {
            record: &caller,
            user: user_id,
            directory: &snapshot,
            now,
        };
        return Ok(Box::pin(summary::handle(b, config, r, caller, store, settings)).await);
    }
    if route.path.ends_with("/assistant") {
        let mut rev = cfg.revision;
        if r.method == "PUT" {
            if !admin {
                return Err(DENIED);
            }
            if let Some(Credential::Session(session)) = &r.credential
                && !runbook_api::mfa::fresh(session, snapshot.security, now)
            {
                return Ok(runbook_api::mfa::step_up(id, snapshot.security));
            }
            if !r.is_browser_session()
                && !b
                    .token_metadata(&caller.org_id, &caller.id)
                    .await
                    .map_err(|_| UNAVAILABLE)?
                    .fresh_mfa_at_issue
            {
                return Err(Error(403, "auth.mfa_token_replacement_required"));
            }
            if r.if_match.as_deref() != Some(&format!("\"assistant-{rev}\"")) {
                return Err(Error(412, "request.precondition_failed"));
            }
            let mut body = r.body;
            if let Some(fields) = body.as_object_mut() {
                fields.remove("effort");
            }
            settings = serde_json::from_value(body).map_err(|_| INVALID)?;
            // The profiles in use, and whether each is the one for summaries.
            let profiles: Vec<_> = [
                (false, settings.enabled, &settings.profile_id),
                (
                    true,
                    settings.summaries.enabled,
                    &settings.summaries.profile_id,
                ),
            ]
            .into_iter()
            .filter(|(_, on, _)| *on)
            .map(|(summary, _, id)| (summary, id.clone()))
            .collect();
            let named = |id: &str| !id.trim().is_empty() && id.len() <= 256;
            if settings.instructions.len() > 8192
                || profiles.iter().any(|(_, profile)| {
                    ![&settings.runner_id, &settings.runner_group_id, profile]
                        .into_iter()
                        .all(|id| named(id))
                })
                || [
                    settings.org_day_usd,
                    settings.org_month_usd,
                    settings.user_day_usd,
                ]
                .iter()
                .any(|v| !v.is_finite() || *v < 0.)
            {
                return Err(INVALID);
            }
            let mut model = String::new();
            let mut limits = assistant::Limits::default();
            settings.summaries.model = None;
            for (summary, profile) in profiles {
                let check = summary::check(b, &store, &settings, &profile)
                    .await
                    .map_err(|_| PROFILE)?;
                if check["ok"] != true {
                    let mut response = Response::error(PROFILE.0, PROFILE.1, id);
                    response.body["message"] = check["reason"].clone();
                    return Ok(response);
                }
                let name = check["model"].as_str().ok_or(PROFILE)?.to_owned();
                if summary {
                    settings.summaries.model = Some(name);
                    continue;
                }
                limits.update(&check);
                settings.effort =
                    serde_json::from_value(check["effort"].clone()).map_err(|_| PROFILE)?;
                model = name;
            }
            if !store
                .configure_with_limits(&settings, &model, rev, limits)
                .await?
            {
                return Err(Error(412, "request.precondition_failed"));
            }
            rev += 1;
        }
        let view = if admin {
            json!(settings)
        } else {
            json!(AssistantSettingsView::Member {
                enabled: settings.enabled,
                model: cfg.model,
                summaries: SummaryStatus {
                    enabled: settings.summaries.enabled,
                    model: settings.summaries.model,
                },
            })
        };
        let mut response = Response::json(200, view, id);
        response.etag = Some(format!("\"assistant-{rev}\""));
        return Ok(response);
    }
    let available = settings.enabled
        || match (route.method, route.path.rsplit('/').next()) {
            ("GET", Some("conversations" | "{id}")) | ("DELETE", Some("{id}")) => true,
            ("GET", Some("usage")) => settings.summaries.enabled,
            _ => false,
        };
    if !available {
        return Err(MISSING);
    }
    let profile = json!([
        settings.runner_id,
        settings.runner_group_id,
        settings.profile_id
    ])
    .to_string();
    let body = match (route.method, route.path.rsplit('/').next().unwrap()) {
        ("GET", "usage") => {
            let q = AnalyticsQuery {
                from: r.query.get("from").ok_or(INVALID)?.clone(),
                to: r.query.get("to").ok_or(INVALID)?.clone(),
                ..Default::default()
            };
            if !q.valid_dates() {
                return Err(INVALID);
            }
            store.usage(&q.from, &q.to, admin).await?
        }
        ("GET", "conversations") => store.list().await?,
        ("POST", "conversations") => {
            store.id = uuid()?;
            store.create(&profile).await?;
            store.get().await?.ok_or(MISSING)?
        }
        ("GET", "{id}") => store.get().await?.ok_or(MISSING)?,
        ("DELETE", "{id}") => {
            if !store.delete().await? {
                return Err(MISSING);
            }
            Value::Null
        }
        ("POST", "stop") => {
            if !r.is_browser_session() {
                return Err(DENIED);
            }
            let signal = turn::signal(&store.id);
            if !store.stop().await? {
                return Err(MISSING);
            }
            if let Some(signal) = signal {
                signal.send_replace(true);
            }
            Value::Null
        }
        ("POST", _) => {
            if !r.is_browser_session() {
                return Err(DENIED);
            }
            let Some(Credential::Session(session)) = r.credential else {
                return Err(DENIED);
            };
            let stream = STREAM.try_with(Clone::clone).map_err(|_| DENIED)?;
            let router = Router::new(b.clone(), config);
            let (decision, input) = if let Some(action) = params.get("action_id") {
                let d: AssistantDecision = serde_json::from_value(r.body).map_err(|_| INVALID)?;
                (
                    Some((
                        action.as_str(),
                        matches!(d.decision, AssistantChoice::Confirm),
                    )),
                    None,
                )
            } else {
                let mut input: AssistantInput =
                    serde_json::from_value(r.body).map_err(|_| INVALID)?;
                // Never forward callback parameters or fragments to the model.
                if let Some(index) = input.context.path.find(['?', '#']) {
                    input.context.path.truncate(index);
                }
                if input.text.trim().is_empty()
                    || input.text.len() > 65536
                    || !tools::local(&input.context.path)
                    || input.context.subject.is_none()
                        && input.context.project_id.as_ref().is_some_and(|v| {
                            v.parse().ok().is_none_or(|p: runbook_model::ProjectId| {
                                !snapshot.projects.contains_key(&p)
                                    || snapshot.project_role(&p, user_id).is_none()
                            })
                        })
                {
                    return Err(INVALID);
                }
                let subject =
                    subjects::resolve(&router, &session, &store, &mut input.context).await?;
                (None, Some((input, subject)))
            };
            let lease = uuid()?;
            match store
                .begin(&lease, &profile, cfg.revision, decision)
                .await?
            {
                Admission::Missing => return Err(MISSING),
                Admission::Busy => return Err(BUSY),
                Admission::Changed => return Err(Error(409, "assistant.profile_changed")),
                Admission::Replay(a) => {
                    emit(&stream.tx, "action", a).await?;
                    emit(&stream.tx, "end", json!({"reason":"complete"})).await?;
                }
                Admission::Ready(state) => {
                    let job = turn::Job {
                        router,
                        stream,
                        session,
                        store,
                        settings,
                        limits: cfg.limits,
                        model: cfg.model,
                        lease,
                    };
                    job.spawn(state, input);
                }
            }
            Value::Null
        }
        _ => return Err(MISSING),
    };
    Ok(Response::json(route.status, body, id))
}

pub async fn sweeper(b: PostgresBackends) {
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        sweep_once(&b).await;
    }
}

pub async fn sweep_once(b: &PostgresBackends) {
    use futures_util::StreamExt;
    let Ok(calls) = assistant::sweep(&b.config).await else {
        return;
    };
    futures_util::stream::iter(calls)
        .for_each_concurrent(4, |call| async move {
            let _ = tokio::time::timeout(Duration::from_secs(5), reconcile(b, call)).await;
        })
        .await;
}

async fn reconcile(b: &PostgresBackends, call: assistant::OpenCall) {
    let store = Store {
        config: b.config.clone(),
        org: call.org,
        user: call.user,
        id: String::new(),
    };
    let response = runner::request(
        b,
        &store,
        &call.runner,
        Endpoint::Lookup(&call.id),
        Value::Null,
    )
    .await;
    let done = match response {
        Ok(r) => match runner::json_body(r).await {
            Ok(v) => v,
            Err(_) => return,
        },
        // Only a runner's lookup 404 after the release lifetime is final.
        Err(Error(404, "assistant.call_not_found")) if call.expired => {
            json!({"call_id":call.id,"status":"released","cost_usd":0,"final":true})
        }
        _ => return,
    };
    if done["call_id"] == call.id && matches!(done["status"].as_str(), Some("settled" | "released"))
    {
        let _ = assistant::settle(&b.config, &done).await;
    }
}
