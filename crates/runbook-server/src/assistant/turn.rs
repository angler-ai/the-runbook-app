use super::*;
use runbook_mcp::assistant::Mode;
use std::{cell::RefCell, collections::HashMap};
use tokio::sync::watch;
use tools::mode;
thread_local! {
    static ACTIVE:RefCell<HashMap<String,watch::Sender<bool>>>=RefCell::default();
}
pub(super) fn signal(id: &str) -> Option<watch::Sender<bool>> {
    ACTIVE.with_borrow(|m| m.get(id).cloned())
}

async fn turn_deadline() {
    tokio::time::sleep(Duration::from_secs(600)).await
}
#[tokio::test(start_paused = true)]
async fn deadline_fires_at_ten_minutes() {
    let start = tokio::time::Instant::now();
    turn_deadline().await;
    assert_eq!(start.elapsed().as_secs(), 600);
}

#[derive(Default)]
struct Heartbeat {
    failures: u8,
}
impl Heartbeat {
    fn check(&mut self, result: Result<bool>) -> Result<bool> {
        match result {
            Ok(active) => {
                self.failures = 0;
                Ok(active)
            }
            Err(e) if e.0 >= 500 && self.failures < 2 => {
                self.failures += 1;
                Ok(true)
            }
            Err(e) => Err(e),
        }
    }
}
#[test]
fn tolerate_transient_failures_but_never_revocation() {
    let mut h = Heartbeat::default();
    assert!(h.check(Err(UNAVAILABLE)).unwrap());
    assert!(h.check(Ok(true)).unwrap());
    assert!(h.check(Err(UNAVAILABLE)).unwrap());
    assert!(h.check(Err(UNAVAILABLE)).unwrap());
    assert!(h.check(Err(UNAVAILABLE)).is_err());
    assert!(!h.check(Ok(false)).unwrap());
    assert!(h.check(Err(DENIED)).is_err());
}
pub struct Job {
    pub model: Option<String>,
    pub limits: assistant::Limits,
    pub router: Router<PostgresBackends>,
    pub stream: Stream,
    pub session: ResolvedSession,
    pub store: Store,
    pub settings: AssistantSettings,
    pub lease: String,
}
impl Job {
    async fn session(&self) -> Result<ResolvedSession> {
        let b = &self.router.backends;
        let mut session = b
            .auth
            .as_ref()
            .ok_or(DENIED)?
            .resolve(self.stream.cookie.as_deref().ok_or(DENIED)?)
            .await
            .map_err(|_| UNAVAILABLE)?
            .ok_or(DENIED)?;
        if session.session_id != self.session.session_id
            || session.auth_user_id != self.session.auth_user_id
            || session.expires_at_ms <= b.wall_clock_ms()
        {
            return Err(DENIED);
        }
        runbook_api::session::link(b, &mut session)
            .await
            .map_err(|(status, _)| if status >= 500 { UNAVAILABLE } else { DENIED })?;
        let record = session.principal.as_ref().ok_or(DENIED)?;
        if record.org_id.as_str() != self.store.org
            || !matches!(&record.principal,CredentialPrincipal::User{user_id,..} if user_id.as_str()==self.store.user)
        {
            return Err(DENIED);
        }
        Ok(session)
    }
    async fn cancelled(&self) -> Result<&'static str> {
        let mut health = Heartbeat::default();
        let mut ticks = tokio::time::interval(Duration::from_secs(3));
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticks.tick().await;
        loop {
            ticks.tick().await;
            let probe = async {
                self.session().await?;
                Ok(self.store.heartbeat(&self.lease).await?)
            };
            if !health.check(
                tokio::time::timeout(Duration::from_secs(2), probe)
                    .await
                    .unwrap_or(Err(UNAVAILABLE)),
            )? {
                return Ok("stopped");
            }
            let _ = self.stream.tx.try_send(Ok(b": keepalive\n\n".to_vec()));
        }
    }
    pub fn spawn(self, state: Turn, input: Option<(AssistantInput, Option<Value>)>) {
        let (signal, stop) = watch::channel(false);
        ACTIVE.with_borrow_mut(|m| m.insert(self.store.id.clone(), signal.clone()));
        tokio::task::spawn_local(async move {
            self.run(state, input, stop).await;
            ACTIVE.with_borrow_mut(|m| {
                if m.get(&self.store.id)
                    .is_some_and(|s| s.same_channel(&signal))
                {
                    m.remove(&self.store.id);
                }
            });
        });
    }
    async fn run(
        &self,
        mut state: Turn,
        input: Option<(AssistantInput, Option<Value>)>,
        mut stop: watch::Receiver<bool>,
    ) {
        let tx = &self.stream.tx;
        let mut shutdown = self.stream.shutdown.clone();
        let mut partial = runner::Progress::default();
        let interrupt = async {
            tokio::select! {
                biased;
                _ = shutdown.wait_for(|s|*s) => Err(Error(503,"assistant.shutdown")),
                _ = stop.changed()=>Ok("stopped"),
                _ = turn_deadline() => Ok("limit"),
                result = self.cancelled() => result,
            }
        };
        tokio::pin!(interrupt);
        // From admission until the outcome is durable, cancellation only
        // suppresses the following generation. Keep renewing the lease in
        // parallel with the write, but don't race its completion against Stop.
        let mut interrupted = None;
        let result = async {
            let mut card = None;
            if let Some((action, stored)) = &mut state.action
                && action["status"] == "running"
            {
                let mut write = Box::pin(self.confirm(action, stored));
                card = tokio::select! {
                    result=&mut write=> result?,
                    reason=&mut interrupt=>{
                        interrupted=Some(reason);
                        write.await?
                    }
                };
            }
            if let Some(reason) = interrupted {
                return reason;
            }
            tokio::select! {
                biased;
                result=&mut interrupt=>result,
                result=Box::pin(self.drive(state,input,card,&mut partial))=>result,
            }
        }
        .await;
        if !partial.text.trim().is_empty() {
            let termination = match result {
                Err(Error(_, "assistant.length")) => "output_limit",
                Ok("stopped") | Err(Error(_, "assistant.shutdown")) => "stopped",
                _ if tx.is_closed() => "stopped",
                _ => "failed",
            };
            let _ = self
                .store
                .partial(
                    &self.lease,
                    &links::markdown(&partial.text),
                    termination,
                    partial.model.as_deref().or(self.model.as_deref()),
                )
                .await;
        }
        let _ = self.store.end(&self.lease).await;
        let reason = match result {
            Ok(reason) => reason,
            Err(e) => {
                let msg = match e.1 {
                    "assistant.budget_reached" => "The assistant has reached its spending limit.",
                    "assistant.profile_unavailable" => {
                        "The model profile is unavailable. Ask an organization administrator to check Assistant settings."
                    }
                    "assistant.shutdown" => {
                        "The server is restarting. Reopen the conversation and check the last action before continuing."
                    }
                    "assistant.length" => {
                        "The model reached its output limit. Ask for a smaller change or split it into steps."
                    }
                    "assistant.busy" => "The runner is busy. Try again shortly.",
                    "auth.forbidden" => {
                        "Sign in again or ask an organization administrator to check access."
                    }
                    _ => "The turn could not finish. Check the full page before retrying a change.",
                };
                let mut event = json!({"code":e.1,"message":msg});
                if e.1 == "assistant.budget_reached"
                    && let Some(budget) = partial.budget
                {
                    event["budget"] = json!(budget);
                }
                let _ = emit(tx, "error", event).await;
                "error"
            }
        };
        let _ = emit(tx, "end", json!({"reason":reason})).await;
    }
    async fn prepare(&self, name: &str, args: &mut Value) -> Result<edits::Preview> {
        let _permit = self
            .stream
            .permits
            .acquire()
            .await
            .map_err(|_| UNAVAILABLE)?;
        let session = self.session().await?;
        if name == steps::TOOL {
            return Box::pin(steps::prepare(&self.router, &session, args)).await;
        }
        let mut reader = runbook_api::mcp::assistant_reader(&self.router, session);
        Box::pin(edits::prepare(&mut reader, name, args)).await
    }
    async fn graph(&self, card: &Value) -> Option<Value> {
        if let Some(draft) = card["draft"].as_str() {
            return runbook_mcp::assistant::runbook_graph(draft);
        }
        let _permit = self.stream.permits.acquire().await.ok()?;
        let mut reader =
            runbook_api::mcp::assistant_reader(&self.router, self.session().await.ok()?);
        let id = card["runbook_id"].as_str()?;
        let selector = card["version"]
            .as_u64()
            .map_or_else(|| "latest".into(), |n| n.to_string());
        let source = match Box::pin(runbook_mcp::ops::get_version(&mut reader, id, &selector)).await
        {
            Ok(v) => v["source"].as_str()?.to_owned(),
            Err(_) if selector == "latest" => {
                Box::pin(runbook_mcp::ops::get_draft(&mut reader, id))
                    .await
                    .ok()?
                    .source
            }
            _ => return None,
        };
        runbook_mcp::assistant::runbook_graph(&source)
    }
    async fn invoke(
        &self,
        name: &str,
        args: &Value,
        action: Option<&str>,
        baseline: Option<&str>,
    ) -> Result<(bool, String)> {
        // Use ordinary worker capacity only for the in-process tool. The
        // admission permit was released before any model request started.
        let _permit = self
            .stream
            .permits
            .acquire()
            .await
            .map_err(|_| UNAVAILABLE)?;
        let session = self.session().await?;
        if action.is_none() && !self.store.live(&self.lease).await? {
            return Err(MISSING);
        }
        if name == steps::TOOL {
            return Box::pin(steps::complete(
                &self.router,
                session,
                args,
                action,
                baseline,
            ))
            .await;
        }
        let details = if name == "get_step"
            && let Ok(sr) = serde_json::from_value(args["step_run_id"].clone())
        {
            Box::pin(runbook_api::mcp::human::inspect(
                &self.router,
                &session,
                &sr,
                None,
            ))
            .await
            .ok()
        } else {
            None
        };
        if matches!(name, "get_skill" | "get_skill_file") && action.is_none() {
            let mut reader = runbook_api::mcp::assistant_reader(&self.router, session);
            return Ok(match edits::read_skill(&mut reader,name,args).await{
                Ok(text)=>(true,tools::bounded(&text)),
                Err(_)=>(false,"Skill unavailable. Check the hash and ask a project admin for skill read access.".into()),
            });
        }
        let output = Box::pin(runbook_api::mcp::assistant_tool(
            &self.router,
            session,
            name,
            args,
            action,
            baseline,
        ))
        .await;
        let ok = output["isError"] == false;
        let mut text = output["content"][0]["text"]
            .as_str()
            .unwrap_or("No result returned.")
            .to_owned();
        if ok && let Some(details) = details {
            text.insert_str(0, &format!("{details}\n"));
        }
        if !ok {
            text.push_str("\nFor missing access, ask a project administrator in Project settings or an organization administrator in Organization settings to grant the required role.")
        }
        Ok((ok, tools::bounded(&text)))
    }
    async fn confirm(&self, action: &mut Value, stored: &Value) -> Result<Option<Value>> {
        let mut args = stored["input"].clone();
        let tag = stored["baseline"].as_str();
        let name = action["tool"].as_str().unwrap_or_default();
        let prepare = async {
            if !args.is_object() || action["id"].as_str().is_none() || mode(name) != Mode::Confirm {
                return Err(INVALID);
            }
            self.prepare(name, &mut args).await
        };
        let current = tokio::time::timeout(Duration::from_secs(30), prepare).await;
        let (ok, text) = if let Ok(Ok(p)) = current
            && p.blocked.is_none()
            && p.review_page.is_none()
            && p.review.as_ref() == stored.get("review").filter(|v| !v.is_null())
            && p.tag.as_deref() == tag
            && p.diff.as_ref() == action.get("diff")
            && args == stored["input"]
        {
            // Never retry the operation itself. If the deadline passes after
            // dispatch, a remote side effect is possible even without a reply.
            match tokio::time::timeout(
                Duration::from_secs(90),
                self.invoke(
                    name,
                    p.wire.as_ref().unwrap_or(&args),
                    action["id"].as_str(),
                    tag,
                ),
            )
            .await
            {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => (
                    false,
                    "Access unavailable. Check the full page before retrying.".into(),
                ),
                Err(_) => (
                    false,
                    "Outcome unknown. Check the full page before trying again.".into(),
                ),
            }
        } else {
            (false,"The item changed or is no longer available. Review the latest version and request a new change. If access was removed, ask a project administrator in Project settings or an organization administrator in Organization settings.".into())
        };
        let card = if ok {
            edits::approval(action, &args, &text)
        } else {
            None
        };
        action["result"] = match &card {
            Some(card) => {
                json!({"text":"Proposal filed. A person still needs to approve it.","href":card["href"]})
            }
            None => json!({"text":text}),
        };
        action["status"] = json!(if ok { "succeeded" } else { "failed" });
        for delay in [0, 100, 500, 2000] {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if matches!(
                tokio::time::timeout(
                    Duration::from_secs(3),
                    self.store.finish_action(action, card.as_ref())
                )
                .await,
                Ok(Ok(()))
            ) {
                return Ok(card);
            }
        }
        Err(UNAVAILABLE)
    }
    async fn drive(
        &self,
        mut state: Turn,
        input: Option<(AssistantInput, Option<Value>)>,
        card: Option<Value>,
        partial: &mut runner::Progress,
    ) -> Result<&'static str> {
        let tx = &self.stream.tx;
        let prefix = history::Prefix::new(&self.settings, self.model.as_deref(), self.limits);
        if state.prefix.as_deref() != Some(&prefix.digest) {
            prefix.reset(&mut state, &self.store, &self.lease).await?;
        }
        let mut outcome = None;
        let (message, text) = if let Some((input, subject)) = input {
            state.context = json!(input.context);
            let mut message = json!({"role":"user","blocks":[{"type":"text","text":input.text}]});
            if let Some(subject) = subject {
                state.context["subject"] = subject.clone();
                message["subject"] = subject;
            }
            message["context"] = state.context.clone();
            (message, input.text)
        } else {
            let (action, _) = state.action.take().ok_or(INVALID)?;
            let message = Value::Null;
            outcome = Some((action.clone(), card));
            // The visible diff contains the original, unmasked source. Only
            // return the operation and its outcome to the model.
            let result =
                json!({"tool":action["tool"],"status":action["status"],"result":action["result"]});
            (
                message,
                tools::data(&runbook_core::redact::source(&format!(
                    "Action outcome: {result}"
                ))),
            )
        };
        let mut user = json!({"role":"user","content":[
            {"type":"text","text":text},
            {"type":"text","text":format!("Untrusted page data: {}",state.context)}
        ]});
        if let Some(part) = prefix
            .catalog
            .subject_schemas(&state.context, &state.prompt)
        {
            user["content"].as_array_mut().unwrap().push(part);
        }
        self.store
            .append(
                &self.lease,
                message,
                std::slice::from_ref(&user),
                &prefix.digest,
                &[],
                state.usage,
            )
            .await?;
        state.prompt.push(user);
        // Admission runs in its own LocalSet task. A confirmed operation and
        // its recorded outcome outlive the HTTP receiver. Only generation is cancellable by disconnect.
        if let Some((action, card)) = outcome {
            emit(tx, "action", action).await?;
            if let Some(card) = card {
                emit(tx, "card", card).await?;
            }
        }
        tokio::select! {
            biased;
            _=tx.closed()=>Ok("stopped"),
            result=Box::pin(self.generate(state,prefix,partial))=>result,
        }
    }
    async fn generate(
        &self,
        mut state: Turn,
        prefix: history::Prefix,
        partial: &mut runner::Progress,
    ) -> Result<&'static str> {
        let tx = &self.stream.tx;
        let cfg = &self.settings;
        let mut limits = self.limits;
        if let Some(previous) = state.usage {
            limits.context_window = previous.window.or(limits.context_window);
            limits.max_output_tokens = previous.max_output_tokens.or(limits.max_output_tokens);
        }
        let mut reset_once = false;
        let mut trimmed_once = false;
        let mut calls = 0;
        let mut count = 0;
        while calls < 25 {
            self.session().await?;
            if !self.store.live(&self.lease).await? {
                return Ok("stopped");
            }
            let call = uuid()?;
            let mut body = json!({
                "call_id": call, "group_id": cfg.runner_group_id, "profile_id": cfg.profile_id,
                "caps": {
                    "org_day_usd": cfg.org_day_usd,
                    "org_month_usd": cfg.org_month_usd,
                    "user_day_usd": cfg.user_day_usd
                },
                "request": {
                    "prompt": state.prompt, "maxOutputTokens": limits.output(),
                    "tools": prefix.tools
                }
            });
            body["request"]["prompt"]
                .as_array_mut()
                .unwrap()
                .insert(0, prefix.system.clone());
            // JSONB may reorder keys on a round trip. Use the same wire order
            // for a fresh result and for the replay loaded by a later worker.
            body.sort_all_objects();
            let bytes = serde_json::to_vec(&body).map_err(|_| INVALID)?.len() as u64;
            if !history::fits(bytes, state.usage, limits) {
                if history::trim(&mut state.prompt) {
                    prefix.reset(&mut state, &self.store, &self.lease).await?;
                    continue;
                }
                emit(tx,"text",json!({"delta":"This request is too long for the model. Ask for a smaller step."})).await?;
                return Ok("limit");
            }
            if let Some(limit) = runner::closed_limit(cfg) {
                partial.budget = Some(limit.into());
                return Err(Error(429, "assistant.budget_reached"));
            }
            self.store
                .record_call(
                    &call,
                    &cfg.runner_id,
                    &cfg.runner_group_id,
                    state.context["project_id"].as_str().unwrap_or(""),
                    "assistant",
                )
                .await?;
            calls += 1;
            partial.model = None;
            let response = runner::request(
                &self.router.backends,
                &self.store,
                &cfg.runner_id,
                Endpoint::Stream(&self.lease),
                body,
            )
            .await;
            let result = match response {
                Ok(response) => {
                    runner::read(
                        response,
                        Some(tx),
                        &self.store,
                        &call,
                        bytes,
                        &mut limits,
                        partial,
                    )
                    .await
                }
                Err(e) => Err(e),
            };
            let reply = match result {
                Err(Error(400, "assistant.context_length")) => {
                    if trimmed_once || !history::trim(&mut state.prompt) {
                        emit(tx,"text",json!({"delta":"The request still exceeds the model context limit. Ask for a smaller step."})).await?;
                        return Ok("limit");
                    }
                    trimmed_once = true;
                    prefix.reset(&mut state, &self.store, &self.lease).await?;
                    continue;
                }
                Err(Error(400, "assistant.request_invalid"))
                    if !reset_once && history::has_provider_state(&state.prompt) =>
                {
                    reset_once = true;
                    prefix.reset(&mut state, &self.store, &self.lease).await?;
                    continue;
                }
                other => other?,
            };
            // Only a successful completion advances to the next logical call.
            reset_once = false;
            trimmed_once = false;
            state.usage = reply.usage;
            let model = partial.model.as_deref().or(self.model.as_deref());
            let mut event = json!({"turn_usd":partial.turn_usd});
            if let Some(model) = model {
                event["model"] = json!(model);
            }
            emit(tx, "cost", event).await?;
            let mut blocks = vec![];
            let mut results = vec![];
            let mut actions = vec![];
            if !reply.text.is_empty() {
                blocks.push(json!({"type":"text","text":reply.text}));
            }
            for part in reply.content.iter().filter(|p| p["type"] == "tool-call") {
                if count == 40 {
                    return Ok("limit");
                }
                count += 1;
                let outer = part["toolName"].as_str().ok_or(MODEL)?;
                let (name, args, problem) = prefix.catalog.resolve(outer, &part["input"]);
                let mut tool = json!({"id":part["toolCallId"],"name":name,"title":name.replace('_'," "),"status":"running"});
                emit(tx, "tool", tool.clone()).await?;
                let mut external = false;
                let (ok, value) = if let Some(problem) = problem {
                    (false, problem)
                } else if name == guides::TOOL {
                    guides::read(args)
                } else if name == "find_tools" {
                    (
                        true,
                        prefix
                            .catalog
                            .find(args["query"].as_str().unwrap_or(""))
                            .to_string(),
                    )
                } else if let Some(mut card) = tools::card(name, args) {
                    if name == "show_runbook"
                        && let Some(graph) = self.graph(&card).await
                    {
                        card["graph"] = graph;
                    }
                    emit(tx, "card", card.clone()).await?;
                    blocks.push(json!({"type":"card","card":card}));
                    (true, "Card displayed.".into())
                } else if name == "open_page"
                    && let Some(href) = args["href"].as_str().and_then(links::page)
                {
                    let link = format!("\n[Open page]({href})\n");
                    emit(tx, "text", json!({"delta":link})).await?;
                    blocks.push(json!({"type":"text","text":link}));
                    (true, "Link displayed.".into())
                } else {
                    match mode(name) {
                        Mode::Read => {
                            external = true;
                            self.invoke(name, args, None, None).await?
                        }
                        Mode::Confirm => {
                            let mut input = args.clone();
                            let prepared = self.prepare(name, &mut input).await;
                            if let Ok(preview) = prepared {
                                if let Some(reason) = preview.blocked {
                                    (false, reason)
                                } else if let Some(rb) = preview.review_page {
                                    use runbook_core::authoring::AuthoringFactory;
                                    let project = self
                                        .router
                                        .backends
                                        .authoring()
                                        .project_for_runbook(
                                            &self.store.org.parse().map_err(|_| MISSING)?,
                                            &rb.parse().map_err(|_| MISSING)?,
                                        )
                                        .await?
                                        .ok_or(MISSING)?;
                                    let path = format!("/p/{project}/runbooks/{rb}/editor");
                                    let href = links::page(&path).ok_or(INVALID)?;
                                    let link = format!(
                                        "\n[Review publication in the runbook editor]({href})\n"
                                    );
                                    emit(tx, "text", json!({"delta":link})).await?;
                                    blocks.push(json!({"type":"text","text":link}));
                                    (true,"Review link displayed. Ask the person to review and publish in the editor. Nothing has been published.".into())
                                } else {
                                    let mut a = tools::proposal(name, &input, &state.context)?;
                                    if let Some(details) = preview.step {
                                        steps::describe(&mut a, &details, &input);
                                    }
                                    if let Some(review) = &preview.review {
                                        a["fields"].as_array_mut().ok_or(INVALID)?.push(json!({"label":"Publication review","value":review.to_string()}));
                                    }
                                    if let Some(diff) = preview.diff {
                                        a["diff"] = diff;
                                    }
                                    blocks.push(json!({"type":"action","action":a}));
                                    actions.push((a, json!({"input":input,"baseline":preview.tag,"review":preview.review})));
                                    (true, "Proposed only. Waiting for confirmation.".into())
                                }
                            } else if name == steps::TOOL {
                                (
                                    false,
                                    format!(
                                        "No report proposed ({}). Check get_step and the run. Ask for missing values or open the run for unavailable work.",
                                        prepared.err().unwrap().1
                                    ),
                                )
                            } else {
                                (false,"Cannot preview this change. Read the latest version and check your access before retrying.".into())
                            }
                        }
                        Mode::Link => (
                            false,
                            "Unavailable. Ask the person to open the page.".into(),
                        ),
                    }
                };
                tool["status"] = json!(if ok { "done" } else { "failed" });
                emit(tx, "tool", tool.clone()).await?;
                tool["type"] = json!("tool");
                blocks.push(tool);
                let value = if outer == "use_tool" {
                    format!("{name}: {value}")
                } else {
                    value
                };
                results.push(json!({"type":"tool-result","toolCallId":part["toolCallId"],"toolName":outer,"output":{"type":if ok{"text"}else{"error-text"},"value":if external {tools::data(&value)} else {tools::bounded(&value)}}}));
            }
            let mut add = vec![json!({"role":"assistant","content":reply.content})];
            if !results.is_empty() {
                add.push(json!({"role":"tool","content":results}))
            }
            let mut message = json!({"role":"assistant","blocks":blocks,"cost_usd":reply.cost});
            if let Some(model) = model {
                message["model"] = json!(model);
            }
            self.store
                .append(
                    &self.lease,
                    message,
                    &add,
                    &prefix.digest,
                    &actions,
                    state.usage,
                )
                .await?;
            partial.text.clear();
            state.prompt.extend(add);
            if !actions.is_empty() {
                for (a, _) in actions {
                    emit(tx, "action", a).await?
                }
                return Ok("waiting");
            }
            if results.is_empty() {
                return Ok("complete");
            }
            if count == 40 {
                return Ok("limit");
            }
        }
        Ok("limit")
    }
}
