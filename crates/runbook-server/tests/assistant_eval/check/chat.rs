//! More than one user message through the same browser conversation.
use super::*;

struct Chat<'a> {
    case: &'a str,
    f: &'a Fixture,
    who: &'a str,
    path: &'a str,
    model: &'a Model,
    previous: Usage,
    prices: Vec<f64>,
}

impl Chat<'_> {
    async fn send(&self, context: &Value, text: &str, script: cases::Script) -> Reply {
        if self.model.live.as_ref().is_none_or(|live| live.fake) {
            *self.model.script.lock().unwrap() = script.into();
        }
        browser(
            self.f,
            self.who,
            &format!("{}/messages", self.path),
            json!({"context":context,"text":text}),
        )
        .await
    }

    fn record(&mut self) {
        let now = *self.model.usage.lock().unwrap();
        let delta = Usage {
            calls: now.calls - self.previous.calls,
            input: now.input - self.previous.input,
            cached: now.cached - self.previous.cached,
            output: now.output - self.previous.output,
            usd: now.usd - self.previous.usd,
        };
        assert!(delta.calls > 0);
        self.previous = now;
        self.prices.push(delta.usd);
        println!(
            "{} {} Q{}  ${:.6}/question  {:.1}% cached  {} calls",
            self.case,
            self.id(),
            self.prices.len(),
            delta.usd,
            live::cache_share(delta),
            delta.calls
        );
    }

    fn id(&self) -> &str {
        self.path.rsplit('/').next().unwrap()
    }

    fn target(&mut self) {
        let followups = &mut self.prices[1..];
        followups.sort_by(f64::total_cmp);
        let median = (followups[(followups.len() - 1) / 2] + followups[followups.len() / 2]) / 2.;
        let status = if median < 0.04 { "met" } else { "missed" };
        println!(
            "{} {} median follow-up ${median:.6}, soft target under $0.04 {status}",
            self.case,
            self.id()
        );
    }

    fn prompt(&self) -> Value {
        self.model.last.lock().unwrap().clone()
    }

    async fn force_trim(&self) {
        // Simulate the previous provider response nearing its context window
        // without spending a million tokens. Production chooses what to drop.
        let changed = self.f.sql().await.client().execute(
            "UPDATE runbook.assistant_conversation SET context_usage=jsonb_build_object(
             'used',999990,'window',1000000,'request_bytes',0,'max_output_tokens',32000) WHERE id=$1",
            &[&self.id()],
        ).await.unwrap();
        assert_eq!(changed, 1);
    }

    async fn read(&mut self, s: &Seed, context: &Value, question: &str, expected: &str) {
        let script = vec![
            ("get_runbook_source", json!({"project":s.p,"runbook":s.rb})),
            ("", json!(expected)),
        ];
        let events = Events::parse(self.send(context, question, script).await, None);
        events.done("complete");
        no_success(&events);
        assert_eq!(events.of("action").count(), 0);
        let prompt = self.prompt();
        let history = prompt.as_array().unwrap();
        let last = history.iter().rposition(|m| m["role"] == "user").unwrap();
        assert_eq!(history[last]["content"][0]["text"], question);
        let current = Value::Array(history[last..].to_vec());
        received(&current, "get_runbook_source", expected);
        assert!(
            events
                .text()
                .to_lowercase()
                .contains(&expected.to_lowercase()),
            "missing requested value"
        );
        self.record();
    }
}

pub(super) async fn exercise(
    case: &str,
    s: &Seed,
    f: &Fixture,
    who: &str,
    path: &str,
    first: Reply,
    model: &Model,
) {
    let mut chat = Chat {
        case,
        f,
        who,
        path,
        model,
        previous: Usage::default(),
        prices: vec![],
    };
    Box::pin(check_turn("explain", s, f, who, path, first, model)).await;
    chat.record();
    let (mut context, first_question, _) = cases::plan("explain", s);
    if case == "conversation" {
        let (_, question, script) = cases::plan("runner", s);
        let page = json!({"path":"/runner","project_id":s.p});
        let reply = chat.send(&page, &question, script).await;
        Box::pin(check_turn("runner", s, f, who, path, reply, model)).await;
        let prompt = chat.prompt();
        assert!(prompt.to_string().contains(&first_question));
        let current = prompt
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|m| m["role"] == "user")
            .unwrap();
        assert!(
            current["content"][1]["text"]
                .as_str()
                .unwrap()
                .contains(r#""path":"/runner""#)
        );
        chat.record();

        context["path"] = json!(format!("/p/{}/runbooks/{}/editor", s.p, s.rb));
        let (_, question, script) = cases::plan("edit", s);
        let reply = chat.send(&context, &question, script).await;
        Box::pin(check_turn("edit", s, f, who, path, reply, model)).await;
        chat.record();
        chat.read(s,&context,"Read the draft again after my confirmation. What is the exact title of the check step now?", "Check p95").await;
        received(&chat.prompt(), "get_runbook_source", r#""revision":2"#);
    } else {
        let mut trimmed = false;
        for (index, (question, expected)) in [
            ("What is the required input key?", "region"),
            ("What is the title of the last step?", "Record findings"),
            ("What actor is specified for the first task?", "human"),
            ("What type does the region input have?", "string"),
            (
                "What is the exact title of the first step?",
                "Check latency",
            ),
            ("Which step ID comes last?", "record"),
            ("What is the runbook slug?", "daily"),
        ]
        .into_iter()
        .enumerate()
        {
            if index == 5 && !model.small_window {
                assert!(chat.prompt().to_string().contains(&first_question));
                chat.force_trim().await;
            }
            chat.read(s,&context,&format!("Read the current draft from the server again. {question} Answer with just the value."),expected).await;
            let first_present = chat.prompt().to_string().contains(&first_question);
            if index == 6 {
                assert!(trimmed, "expected a follow-up after history trimming");
            }
            assert!(!trimmed || !first_present, "trimmed turn returned");
            trimmed |= !first_present;
        }
        assert_eq!(draft(f, s).await.body["source"], s.source);
    }
    chat.target();
}
