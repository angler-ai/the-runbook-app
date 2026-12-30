//! What a summary is written from. Every read goes through the ordinary API
//! as the caller, so anything they cannot read is simply absent.
use super::*;
use crate::log::rfc3339;
use runbook_mcp::{
    backend::{AsyncBackend, BackendError, HttpCall},
    catalog::walk,
    ops,
};
use std::collections::{BTreeMap, BTreeSet};

/// About 12,000 tokens: JSON-like text and IDs take three bytes or more each.
const MAX: usize = 36_000;
/// Room for the closing note on what was left out.
const NOTE: usize = 600;
const SOURCE_LINE: usize = 16_000;
const WEEK_MS: i64 = 7 * 86_400_000;

type Read<T> = std::result::Result<T, BackendError>;

/// The page itself, read as the caller. Its errors are the page's own.
pub struct Page {
    /// Changes over time, so its summary is kept only briefly.
    pub live: bool,
    pub project: Option<String>,
    pub runbook: Option<String>,
    pub execution: Option<String>,
    body: Value,
}

pub struct Context<'a> {
    pub org: &'a str,
    pub user: &'a str,
    pub now: i64,
}

/// What the model is given.
pub struct Found {
    pub text: String,
    /// Some facts did not fit.
    pub truncated: bool,
    /// Every path the text offers as a link. Links that arrived inside a
    /// value are not among them.
    pub links: BTreeSet<String>,
}

/// Lines in order of use, up to a fixed size. Counts what did not fit.
#[derive(Default)]
struct Facts {
    text: String,
    truncated: bool,
    omitted: Vec<String>,
    links: BTreeSet<String>,
}
impl Facts {
    fn link(&mut self, name: &str, path: String) -> String {
        let link = format!("[{name}]({path})");
        self.links.insert(path);
        link
    }
    fn line(&mut self, line: &str) -> bool {
        if self.text.len() + line.len() + 1 > MAX - NOTE {
            self.truncated = true;
            return false;
        }
        self.text.push_str(line);
        self.text.push('\n');
        true
    }
    fn field(&mut self, label: &str, value: &Value, max: usize) {
        let value = self.clip(value, max);
        if !value.is_empty() {
            self.line(&format!("{label}: {value}"));
        }
    }
    /// One line of a value, cut to `max` bytes.
    fn clip(&mut self, value: &Value, max: usize) -> String {
        let text = match value {
            Value::Null => return String::new(),
            Value::String(s) => s.split_whitespace().collect::<Vec<_>>().join(" "),
            Value::Object(o) if o.is_empty() => return String::new(),
            Value::Array(a) if a.is_empty() => return String::new(),
            other => other.to_string(),
        };
        if text.len() <= max {
            return text;
        }
        self.truncated = true;
        format!("{}...", &text[..text.floor_char_boundary(max)])
    }
    fn section(&mut self, title: &str, lines: Vec<String>) {
        if lines.is_empty() {
            return;
        }
        let total = lines.len();
        let mut shown = 0;
        if self.line(&format!("\n{title}:")) {
            shown = lines
                .iter()
                .take_while(|line| self.line(&format!("- {line}")))
                .count();
        }
        if shown < total {
            self.leave_out(&format!("{title}: {} of {total}", total - shown));
        }
    }
    fn leave_out(&mut self, what: &str) {
        self.truncated = true;
        self.omitted.push(what.into());
    }
    fn finish(mut self) -> Found {
        if self.truncated {
            let mut note = "\nLeft out because of size: ".to_owned();
            note.push_str(&if self.omitted.is_empty() {
                "the rest of long values".into()
            } else {
                self.omitted.join("; ")
            });
            self.text
                .push_str(&note[..note.floor_char_boundary(NOTE.min(note.len()))]);
        }
        // Each value was redacted as it was read. A label and its value on one
        // line can form a credential that neither was alone.
        let clean =
            runbook_core::redact::redact_lines(self.text.lines().map(str::to_owned).collect());
        let text = clean.join("\n");
        self.links
            .retain(|path| text.contains(&format!("]({path})")));
        Found {
            text,
            truncated: self.truncated,
            links: self.links,
        }
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}
fn at(value: &Value) -> String {
    value.as_i64().map(clock).unwrap_or_default()
}
/// The model repeats times as it reads them, so give it a readable one.
fn clock(ms: i64) -> String {
    rfc3339(ms)[..19].replace('T', " ") + " UTC"
}
fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
/// Join the parts that say something.
fn join(parts: &[String]) -> String {
    parts
        .iter()
        .filter(|p| !p.is_empty())
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(", ")
}
fn labelled(label: &str, value: impl AsRef<str>) -> String {
    let value = value.as_ref();
    if value.is_empty() {
        String::new()
    } else {
        format!("{label} {value}")
    }
}

/// A supporting read. What this person may not see, or no longer exists, is
/// left out. An outage is an error, so it never passes for an empty page.
async fn optional(reader: &mut impl AsyncBackend, call: HttpCall) -> Read<Option<Value>> {
    absent(reader.call(call).await.map(|reply| reply.body))
}
fn absent<T>(result: Read<T>) -> Read<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e)
            if e.status()
                .is_some_and(|s| (400..500).contains(&s) && s != 429) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

struct People(BTreeMap<String, String>);
impl People {
    async fn read(reader: &mut impl AsyncBackend, c: &Context<'_>) -> Read<Self> {
        let mut names = BTreeMap::new();
        for (kind, label) in [("users", "name"), ("teams", "title")] {
            let path = format!("/v1/orgs/{}/{kind}", c.org);
            for item in absent(walk(reader, &path).await)?.unwrap_or_default() {
                let name = if text(&item, "id") == c.user {
                    format!("{} (the reader)", text(&item, label))
                } else {
                    text(&item, label).to_owned()
                };
                for key in ["id", "slug"] {
                    if let Some(id) = item[key].as_str() {
                        names.insert(id.to_owned(), name.clone());
                    }
                }
            }
        }
        Ok(Self(names))
    }
    fn name(&self, id: &str) -> String {
        self.0
            .get(id)
            .cloned()
            .unwrap_or_else(|| "someone".to_owned())
    }
    fn recipients(&self, value: &Value) -> String {
        list(value)
            .iter()
            .map(|r| {
                let name = self.name(text(r, "reference"));
                if r["kind"] == "team" {
                    format!("team {name}")
                } else {
                    name
                }
            })
            .collect::<Vec<_>>()
            .join(" or ")
    }
    fn actor(&self, value: &Value) -> String {
        match value["kind"].as_str() {
            Some("human") => self.name(text(value, "user_id")),
            Some("agent") => format!("agent {}", text(value, "name")),
            Some("system") => "the system".into(),
            _ => String::new(),
        }
    }
}

pub async fn open(
    reader: &mut impl AsyncBackend,
    c: &Context<'_>,
    subject: &SummarySubject,
) -> Read<Page> {
    let id = subject.id.as_deref().unwrap_or_default();
    let project = subject.project_id.as_deref().unwrap_or_default();
    let mut page = Page {
        live: true,
        project: None,
        runbook: None,
        execution: None,
        body: Value::Null,
    };
    page.body = match subject.kind {
        SummaryKind::Run => {
            let call = HttpCall::get(format!("/v1/executions/{id}/report"));
            let body = reader.call(call).await?.body;
            let run = &body["header"];
            page.live = !matches!(text(run, "status"), "succeeded" | "failed" | "cancelled");
            page.project = run["project_id"].as_str().map(str::to_owned);
            page.execution = Some(id.into());
            body
        }
        SummaryKind::Runbook => {
            let body = reader
                .call(HttpCall::get(format!("/v1/runbooks/{id}")))
                .await?
                .body;
            page.live = body["latest_version"].is_null();
            page.runbook = Some(id.into());
            body
        }
        SummaryKind::Home => json!(walk(reader, &format!("/v1/orgs/{}/projects", c.org)).await?),
        SummaryKind::Project => {
            let path = format!("/v1/projects/{project}/runbooks");
            let body = reader
                .call(HttpCall::get(path).query("limit", "100"))
                .await?
                .body;
            page.project = Some(project.into());
            body
        }
        SummaryKind::Analytics => {
            let call = analytics(c, "summary", subject);
            reader.call(call).await?.body
        }
    };
    Ok(page)
}

pub async fn gather(
    reader: &mut impl AsyncBackend,
    c: &Context<'_>,
    subject: &SummarySubject,
    page: &Page,
) -> Read<Found> {
    let mut f = Facts::default();
    match subject.kind {
        SummaryKind::Run => Box::pin(run(reader, c, page, &mut f)).await?,
        SummaryKind::Runbook => Box::pin(runbook(reader, c, page, &mut f)).await?,
        SummaryKind::Home => Box::pin(home(reader, c, page, &mut f)).await?,
        SummaryKind::Project => Box::pin(project(reader, c, page, &mut f)).await?,
        SummaryKind::Analytics => Box::pin(costs(reader, c, subject, page, &mut f)).await?,
    }
    Ok(f.finish())
}

async fn run(
    reader: &mut impl AsyncBackend,
    c: &Context<'_>,
    page: &Page,
    f: &mut Facts,
) -> Read<()> {
    let people = People::read(reader, c).await?;
    let run = &page.body["header"];
    if page.live {
        f.line(&format!("Time now: {}", clock(c.now)));
    }
    f.field("Run", &run["title"], 300);
    f.field("Status", &run["status"], 40);
    f.field("Why it ended", &run["terminal_reason"], 1000);
    f.field("Result", &run["result"], 1500);
    f.field("Runbook", &run["runbook_slug"], 200);
    if let Some(by) = run["created_by"].as_str() {
        let by = match by.strip_prefix("human:") {
            Some(id) => people.name(id),
            None => by.to_owned(),
        };
        f.line(&format!("Started by: {by}"));
    }
    f.line(&format!("Started: {}", at(&run["started_at_ms"])));
    if !run["completed_at_ms"].is_null() {
        f.line(&format!("Finished: {}", at(&run["completed_at_ms"])));
    }
    // The run page's own total, so a summary and the page agree.
    if let Some(total) = run["progress"]["total"].as_u64() {
        f.line(&format!(
            "Progress: {} of {total} steps done (a loop or group counts as one step)",
            run["progress"]["done"]
        ));
    }
    f.line(&format!(
        "Steps with each loop item counted: {}",
        step_counts(&page.body)
    ));
    f.field("Inputs", &run["inputs"], 1500);
    f.field("Fields", &run["fields"], 1000);

    let views: BTreeMap<&str, &Value> = list(&run["steps"])
        .iter()
        .map(|v| (text(v, "id"), v))
        .collect();
    let (mut open, mut done, mut failed) = (vec![], vec![], vec![]);
    for step in list(&page.body["sections"]) {
        let view = views.get(text(step, "step_run_id")).copied();
        let line = step_line(f, &people, step, view.unwrap_or(&Value::Null));
        match text(step, "status") {
            "failed" | "timed_out" | "expired" => {
                failed.push(step);
                open.push(line);
            }
            "succeeded" | "skipped" | "cancelled" => done.push(line),
            "pending" => {}
            _ => open.push(line),
        }
    }
    let late = list(&run["overdue_steps"])
        .iter()
        .map(|s| format!("{} was due {}", text(s, "title"), at(&s["due_at_ms"])))
        .chain(list(&run["attention_steps"]).iter().map(|s| {
            format!(
                "{}: {} since {}",
                text(s, "title"),
                text(s, "reason").replace('_', " "),
                at(&s["since_at_ms"])
            )
        }))
        .collect();
    f.section("Failed, waiting or running steps", open);
    f.section("Steps that need attention", late);
    // The last failures explain the outcome best.
    for step in failed.iter().rev().take(2) {
        let lines = log_tail(reader, f, text(step, "step_run_id")).await?;
        f.section(&format!("End of the log of {}", text(step, "title")), lines);
    }
    f.section("Completed steps, in order", done);
    let next = list(&run["unstarted_steps"])
        .iter()
        .map(|s| {
            format!(
                "{} ({})",
                text(s, "title"),
                text(s, "status").replace('_', " ")
            )
        })
        .collect();
    f.section("Steps not started", next);
    let amended = list(&run["amendments"])
        .iter()
        .map(|a| {
            join(&[
                format!("{} amended a step", people.actor(&a["by"])),
                labelled("status now", text(&a["to"], "status")),
                labelled("because", f.clip(&a["reason"], 500)),
            ])
        })
        .collect();
    f.section("Amendments", amended);
    let comments = list(&run["resume_brief"]["comments"])
        .iter()
        .rev()
        .map(|v| {
            let body = f.clip(&v["body"], 500);
            format!("{}: {body}", people.name(text(v, "author")))
        })
        .collect();
    f.section("Comments, newest first", comments);
    Ok(())
}

/// How many steps are in each state. A failed step is finished but not done.
fn step_counts(report: &Value) -> String {
    let steps = list(&report["sections"]);
    let unstarted = list(&report["header"]["unstarted_steps"]);
    let states: Vec<_> = steps
        .iter()
        .chain(unstarted)
        .map(|s| match text(s, "status") {
            "succeeded" => "succeeded",
            "failed" | "timed_out" | "expired" => "failed",
            "skipped" => "skipped",
            "cancelled" => "cancelled",
            "pending" | "not_run" => "not started",
            _ => "running or waiting",
        })
        .collect();
    let mut parts = vec![format!("{} in total", states.len())];
    for state in [
        "succeeded",
        "failed",
        "cancelled",
        "running or waiting",
        "skipped",
        "not started",
    ] {
        let n = states.iter().filter(|s| **s == state).count();
        if n > 0 || state == "succeeded" {
            parts.push(format!("{n} {state}"));
        }
    }
    parts.join(", ")
}

fn step_line(f: &mut Facts, people: &People, step: &Value, view: &Value) -> String {
    let failure = Some(text(step, "failure_type"))
        .filter(|kind| *kind != text(step, "status"))
        .unwrap_or_default();
    let mut parts = vec![
        format!("{}: {}", text(step, "title"), text(step, "status")),
        labelled("verdict", text(step, "verdict")),
        labelled("failure", failure.replace('_', " ")),
        labelled("by", people.actor(&step["actor"])),
        labelled("finished", at(&step["completed_at_ms"])),
    ];
    let approval = &step["approval"];
    let open = matches!(text(step, "status"), "ready" | "claimed" | "waiting");
    if open {
        let mut on = people.recipients(&approval["eligible_recipients"]);
        if on.is_empty() {
            on = people.recipients(&step["assignee"]["recipients"]);
        }
        if on.is_empty() {
            on = text(&view["runner"], "agent_name").to_owned();
        }
        parts.push(labelled("waiting on", on));
        let reason = text(&view["runner"], "waiting_reason").replace('_', " ");
        parts.push(labelled("reason", reason));
        parts.push(labelled("for signal", text(&view["wait"], "signal")));
        parts.push(labelled("until", at(&view["wait"]["until_ms"])));
        parts.push(labelled("asks", f.clip(&approval["prompt"], 400)));
    }
    parts.push(labelled(
        "blocked",
        f.clip(&approval["blocked_reason"], 300),
    ));
    for d in list(&approval["decisions"]) {
        let by = match text(d, "by") {
            "human" => people.name(text(d, "user_id")),
            "agent" => format!("agent {}", text(d, "agent_name")),
            _ => "policy".into(),
        };
        parts.push(format!("{by} chose {}", text(d, "option")));
        parts.push(labelled("saying", f.clip(&d["comment"], 300)));
    }
    if !step["call"].is_null() {
        parts.push(labelled(
            "child run",
            text(&step["call"], "child_execution_id"),
        ));
        parts.push(labelled("child error", f.clip(&step["call"]["error"], 300)));
    }
    parts.push(labelled("summary:", f.clip(&step["summary"], 800)));
    parts.push(labelled("outputs:", f.clip(&step["outputs"], 500)));
    join(&parts)
}

/// The last lines of a failed step's log. Pages only go forward.
async fn log_tail(reader: &mut impl AsyncBackend, f: &mut Facts, step: &str) -> Read<Vec<String>> {
    const LINES: usize = 25;
    let mut tail: Vec<String> = vec![];
    let mut cursor = "0".to_owned();
    for _ in 0..5 {
        let call = HttpCall::get(format!("/v1/step-runs/{step}/logs"))
            .query("limit", "1000")
            .query("cursor", cursor);
        let Some(page) = optional(reader, call).await? else {
            return Ok(vec![]);
        };
        tail.extend(
            list(&page["lines"])
                .iter()
                .map(|l| text(l, "line").to_owned()),
        );
        tail.drain(..tail.len().saturating_sub(LINES));
        if page["has_more"] != true {
            return Ok(tail.iter().map(|l| f.clip(&json!(l), 400)).collect());
        }
        cursor = text(&page, "next_cursor").to_owned();
    }
    f.leave_out("a very long step log");
    Ok(vec![])
}

async fn runbook(
    reader: &mut impl AsyncBackend,
    c: &Context<'_>,
    page: &Page,
    f: &mut Facts,
) -> Read<()> {
    let view = &page.body;
    let id = page.runbook.as_deref().unwrap_or_default();
    f.field("Runbook", &view["title"], 300);
    f.field("Description", &view["description"], 2000);
    f.field("Tags", &view["tags"], 300);
    if view["archived"] == true {
        f.line("Archived: it can no longer start.");
    }
    let (source, project) = if page.live {
        f.line("Never published. This describes the draft.");
        let draft = absent(ops::get_draft(reader, id).await)?;
        (draft.map(|d| d.source), None)
    } else {
        f.field("Latest version", &view["latest_version"], 20);
        let version = absent(ops::get_version(reader, id, "latest").await)?;
        let source = version.and_then(|v| v["source"].as_str().map(str::to_owned));
        (source, page.project.as_deref())
    };
    if let Some(project) = project {
        let path = format!("/v1/projects/{project}/schedules");
        let call = HttpCall::get(path).query("runbook", text(view, "slug"));
        let schedules = optional(reader, call).await?.unwrap_or_default();
        let schedules = list(&schedules["items"])
            .iter()
            .map(|s| {
                join(&[
                    if s["schedule"] == true {
                        "schedule".into()
                    } else {
                        "webhook".into()
                    },
                    text(s, "cron").to_owned(),
                    text(s, "timezone").to_owned(),
                    if s["paused"] == true {
                        "paused".into()
                    } else {
                        "on".into()
                    },
                ])
            })
            .collect();
        f.section("Schedules and webhooks", schedules);
        // Only finished runs, so the facts hold still between them.
        let call = HttpCall::get(format!("/v1/projects/{project}/executions"))
            .query("runbook", id)
            .query("status", "succeeded,failed,cancelled")
            .query("limit", "20");
        let runs = optional(reader, call).await?.unwrap_or_default();
        let runs = named(list(&runs["items"]).to_vec());
        let people = People::read(reader, c).await?;
        let runs = explained(reader, f, &people, &runs, 5).await?;
        f.section("Latest finished runs, newest first", runs);
    }
    if let Some(source) = source {
        let lines = source
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| f.clip_source(l))
            .collect::<Vec<_>>();
        let total = lines.len();
        f.line("\nSource (YAML):");
        let shown = lines.iter().take_while(|l| f.line(l)).count();
        if shown < total {
            f.leave_out(&format!("source lines: {} of {total}", total - shown));
        }
    }
    Ok(())
}
impl Facts {
    /// Indentation carries meaning in YAML. A whole JSON source is one line.
    fn clip_source(&mut self, line: &str) -> String {
        if line.len() <= SOURCE_LINE {
            return line.trim_end().into();
        }
        self.truncated = true;
        format!("{}...", &line[..line.floor_char_boundary(SOURCE_LINE)])
    }
}

fn run_line(f: &mut Facts, run: &Value) -> String {
    join(&[
        f.link(text(run, "title"), format!("/x/{}", text(run, "id"))),
        text(run, "status").into(),
        labelled("created", at(&run["created_at_ms"])),
        labelled("finished", at(&run["completed_at_ms"])),
    ])
}

/// Runs in these statuses, newest first, and whether there are more.
async fn runs(
    reader: &mut impl AsyncBackend,
    project: &str,
    status: &str,
    from: Option<i64>,
    limit: usize,
) -> Read<(Vec<Value>, bool)> {
    let mut call = HttpCall::get(format!("/v1/projects/{project}/executions"))
        .query("limit", limit.to_string());
    if !status.is_empty() {
        call = call.query("status", status);
    }
    if let Some(from) = from {
        call = call.query("from", from.to_string());
    }
    let page = optional(reader, call).await?.unwrap_or_default();
    Ok((
        list(&page["items"]).to_vec(),
        page["next_cursor"].is_string(),
    ))
}

/// Runs of a page that is about one project, which needs no name.
fn named(runs: Vec<Value>) -> Vec<(String, Value)> {
    runs.into_iter().map(|run| (String::new(), run)).collect()
}

/// These runs, and why the first `details` that did not end well failed or
/// what they wait for.
async fn explained(
    reader: &mut impl AsyncBackend,
    f: &mut Facts,
    people: &People,
    runs: &[(String, Value)],
    mut details: usize,
) -> Read<Vec<String>> {
    let mut lines = vec![];
    for (project, run) in runs {
        let mut parts = vec![run_line(f, run), labelled("project", project)];
        if details > 0 && !matches!(text(run, "status"), "succeeded" | "cancelled") {
            details -= 1;
            let call = HttpCall::get(format!("/v1/executions/{}/report", text(run, "id")));
            if let Some(body) = optional(reader, call).await? {
                parts.push(labelled(
                    "reason",
                    f.clip(&body["header"]["terminal_reason"], 300),
                ));
                let steps = list(&body["sections"]);
                let step = steps.iter().rev().find(|s| {
                    matches!(
                        text(s, "status"),
                        "failed" | "timed_out" | "expired" | "waiting" | "ready" | "claimed"
                    )
                });
                if let Some(step) = step {
                    parts.push(labelled("step", step_line(f, people, step, &Value::Null)));
                }
            }
        }
        lines.push(join(&parts));
    }
    Ok(lines)
}

/// This person's open tasks, optionally in one project.
async fn tasks(
    reader: &mut impl AsyncBackend,
    f: &mut Facts,
    projects: &BTreeMap<&str, &str>,
) -> Read<()> {
    let call = HttpCall::get("/v1/me/tasks").query("limit", "100");
    let Some(inbox) = optional(reader, call).await? else {
        f.line("The reader's own tasks are unknown: this credential cannot read them.");
        return Ok(());
    };
    let lines: Vec<String> = list(&inbox["items"])
        .iter()
        .filter_map(|t| {
            let project = projects.get(text(t, "project_id"))?;
            Some(join(&[
                format!(
                    "{}: {}",
                    text(t, "kind").replace('_', " "),
                    text(t, "title")
                ),
                labelled(
                    "in run",
                    f.link(
                        text(t, "execution_title"),
                        format!("/x/{}", text(t, "execution_id")),
                    ),
                ),
                labelled("project", project),
                labelled("since", at(&t["since_ms"])),
            ]))
        })
        .collect();
    if lines.is_empty() {
        f.line("Waiting for the reader: 0");
    }
    f.section("Waiting for the reader", lines);
    if inbox["next_cursor"].is_string() {
        f.leave_out("older tasks of the reader");
    }
    Ok(())
}

async fn home(
    reader: &mut impl AsyncBackend,
    c: &Context<'_>,
    page: &Page,
    f: &mut Facts,
) -> Read<()> {
    const PROJECTS: usize = 15;
    let people = People::read(reader, c).await?;
    f.line(&format!("Time now: {}", clock(c.now)));
    let projects: BTreeMap<&str, &str> = list(&page.body)
        .iter()
        .filter(|p| p["archived"] != true)
        .map(|p| (text(p, "id"), text(p, "title")))
        .collect();
    f.line(&format!("Projects the reader can open: {}", projects.len()));
    tasks(reader, f, &projects).await?;
    let call = HttpCall::get("/v1/me/publication-reviews").query("view", "review");
    let reviews = optional(reader, call).await?.unwrap_or_default();
    let reviews = list(&reviews["items"])
        .iter()
        .filter_map(|r| {
            let id = text(r, "project_id");
            let project = projects.get(id)?;
            let (slug, proposal) = (text(r, "slug"), text(r, "proposal_id"));
            let link = f.link(slug, format!("/p/{id}/publish-proposals/{proposal}"));
            Some(format!("{link}, project {project}"))
        })
        .collect();
    f.section("Runbook changes the reader can review", reviews);

    let (mut failed, mut active, mut more) = (vec![], vec![], false);
    for (id, title) in projects.iter().take(PROJECTS) {
        let from = Some(c.now - WEEK_MS);
        for (status, from, into) in [
            ("failed", from, &mut failed),
            ("waiting,paused,queued,running", None, &mut active),
        ] {
            let (found, rest) = runs(reader, id, status, from, 5).await?;
            more |= rest;
            into.extend(found.into_iter().map(|run| ((*title).to_owned(), run)));
        }
    }
    for list in [&mut failed, &mut active] {
        list.sort_by_key(|(_, run)| std::cmp::Reverse(run["created_at_ms"].as_i64()));
    }
    let failed = explained(reader, f, &people, &failed, 5).await?;
    let active = explained(reader, f, &people, &active, 5).await?;
    if failed.is_empty() {
        f.line("Failed runs in the last 7 days: 0");
    }
    f.section("Failed runs, last 7 days", failed);
    f.section("Runs under way or waiting", active);
    if more {
        f.leave_out("more runs of busy projects");
    }
    if projects.len() > PROJECTS {
        f.leave_out(&format!("{} projects", projects.len() - PROJECTS));
    }
    Ok(())
}

async fn project(
    reader: &mut impl AsyncBackend,
    c: &Context<'_>,
    page: &Page,
    f: &mut Facts,
) -> Read<()> {
    let id = page.project.as_deref().unwrap_or_default();
    let people = People::read(reader, c).await?;
    let projects = absent(walk(reader, &format!("/v1/orgs/{}/projects", c.org)).await)?;
    let title = projects
        .iter()
        .flatten()
        .find(|p| p["id"] == id)
        .map_or("this project", |p| text(p, "title"));
    f.line(&format!("Time now: {}", clock(c.now)));
    f.line(&format!("Project: {title}"));
    tasks(reader, f, &BTreeMap::from([(id, "")])).await?;

    let week = Some(c.now - WEEK_MS);
    let (failed, more) = runs(reader, id, "failed", week, 10).await?;
    let failed = explained(reader, f, &people, &named(failed), 5).await?;
    if failed.is_empty() {
        f.line("Failed runs in the last 7 days: 0");
    }
    f.section("Failed runs, last 7 days", failed);
    if more {
        f.leave_out("older failed runs");
    }
    let (active, more) = runs(reader, id, "waiting,paused,queued,running", None, 10).await?;
    let active = explained(reader, f, &people, &named(active), 5).await?;
    f.section("Runs under way or waiting", active);
    if more {
        f.leave_out("more runs under way");
    }
    let (recent, more) = runs(reader, id, "", week, 100).await?;
    let mut counts = BTreeMap::<&str, usize>::new();
    for run in &recent {
        *counts.entry(text(run, "status")).or_default() += 1;
    }
    let counts = counts
        .iter()
        .map(|(status, n)| format!("{status} {n}"))
        .collect::<Vec<_>>();
    if counts.is_empty() {
        f.line("Runs in the last 7 days: 0");
    } else {
        let which = if more { "Newest 100 runs" } else { "All runs" };
        f.line(&format!(
            "\n{which} of the last 7 days: {}",
            counts.join(", ")
        ));
    }
    let call = HttpCall::get(format!("/v1/projects/{id}/publish-proposals")).query("limit", "20");
    let proposals = optional(reader, call).await?.unwrap_or_default();
    let proposals = list(&proposals["items"])
        .iter()
        .map(|p| {
            let link = format!("/p/{id}/publish-proposals/{}", text(p, "proposal_id"));
            join(&[
                f.link(text(p, "runbook_slug"), link),
                text(p, "status").into(),
                labelled("proposed", at(&p["created_at"])),
                labelled("decided", at(&p["decided_at"])),
            ])
        })
        .collect();
    f.section("Proposed runbook changes, newest first", proposals);
    let runbooks: Vec<_> = list(&page.body["items"])
        .iter()
        .filter(|r| r["archived"] != true)
        .map(|r| {
            let link = format!("/p/{id}/runbooks/{}", text(r, "runbook_id"));
            let last = &r["last_run"];
            join(&[
                f.link(r["title"].as_str().unwrap_or(text(r, "slug")), link),
                r["latest_version"]
                    .as_i64()
                    .map_or("not published".into(), |v| format!("version {v}")),
                if r["draft_ahead"] == true {
                    "has unpublished edits".into()
                } else {
                    String::new()
                },
                labelled("last run", text(last, "status")),
                labelled("on", at(&last["created_at_ms"])),
            ])
        })
        .collect();
    let more = page.body["next_cursor"].is_string();
    if runbooks.is_empty() && !more {
        f.line("Runbooks: 0");
    }
    f.section("Runbooks", runbooks);
    if more {
        f.leave_out("more runbooks");
    }
    Ok(())
}

fn analytics(c: &Context<'_>, report: &str, subject: &SummarySubject) -> HttpCall {
    let mut call = HttpCall::get(format!("/v1/orgs/{}/analytics/{report}", c.org));
    if let Some(q) = &subject.filters {
        call = call.query("from", &q.from).query("to", &q.to);
        if let Some(tz) = &q.tz {
            call = call.query("tz", tz);
        }
        for (name, values) in filters(q) {
            if !values.is_empty() {
                // The in-process request has one string for each key.
                call = call.query(name, values.join("\0"));
            }
        }
    }
    call
}
pub fn filters(q: &SummaryFilters) -> [(&'static str, &Vec<String>); 7] {
    [
        ("project", &q.project),
        ("runbook", &q.runbook),
        ("runner_group", &q.runner_group),
        ("agent", &q.agent),
        ("model", &q.model),
        ("status", &q.status),
        ("start_kind", &q.start_kind),
    ]
}

async fn costs(
    reader: &mut impl AsyncBackend,
    c: &Context<'_>,
    subject: &SummarySubject,
    page: &Page,
    f: &mut Facts,
) -> Read<()> {
    let body = &page.body;
    f.line(&format!(
        "Period: {} to {}, time zone {}. The previous period has the same length.",
        text(body, "from"),
        text(body, "to"),
        text(body, "tz")
    ));
    f.field("Data starts", &body["data_since"], 20);
    if let Some(q) = &subject.filters {
        for (name, values) in filters(q) {
            let name = name.replace('_', " ");
            match values.len() {
                0 => {}
                // IDs mean nothing to a reader. The tables below have names.
                n if matches!(name.as_str(), "project" | "runbook" | "runner group") => {
                    f.line(&format!("Filtered to {n} chosen {name}(s)"));
                }
                _ => f.field(&format!("Only {name}"), &json!(values.join(", ")), 500),
            }
        }
    }
    for (title, key) in [("This period", "current"), ("Previous period", "previous")] {
        f.section(title, vec![measures(&body[key])]);
    }
    for (by, sort, title) in [
        ("runbook", "total_usd", "Most expensive runbooks"),
        ("model", "total_usd", "Most expensive models"),
        ("project", "total_usd", "Most expensive projects"),
        ("agent", "total_usd", "Most expensive agents"),
        ("runbook", "failed", "Runbooks with the most failed runs"),
        ("step", "step_failures", "Steps that failed most"),
    ] {
        let call = analytics(c, "breakdown", subject)
            .query("by", by)
            .query("sort", sort)
            .query("limit", "8");
        let table = optional(reader, call).await?.unwrap_or_default();
        let lines = list(&table["items"])
            .iter()
            .filter(|item| item[sort].as_f64().is_some_and(|n| n > 0.))
            .map(|item| {
                let failures = item["step_failures"]
                    .as_i64()
                    .filter(|_| by == "step")
                    .map_or(String::new(), |n| format!("{n} step failures"));
                join(&[
                    f.clip(&item["label"], 200),
                    labelled("in", text(item, "runbook_label")),
                    failures,
                    measures(item),
                ])
            })
            .collect();
        f.section(title, lines);
    }
    Ok(())
}
fn measures(v: &Value) -> String {
    let mut parts = vec![];
    for (key, label) in [
        ("runs", "runs"),
        ("succeeded", "succeeded"),
        ("failed", "failed"),
        ("cancelled", "cancelled"),
    ] {
        if let Some(n) = v[key].as_i64() {
            parts.push(format!("{n} {label}"));
        }
    }
    for (key, label) in [
        ("total_usd", "total cost"),
        ("model_usd", "models in runs"),
        ("compute_usd", "compute"),
        ("assistant_usd", "assistant"),
        ("summaries_usd", "page summaries"),
        (
            "untied_usd",
            "spent outside runs (assistant and page summaries included)",
        ),
        ("cost_per_run_usd", "cost per run"),
    ] {
        if let Some(usd) = v[key].as_f64() {
            parts.push(if usd > 0. && usd < 0.01 {
                format!("{label} under $0.01")
            } else {
                format!("{label} ${usd:.2}")
            });
        }
    }
    for (key, label) in [
        ("duration_p50_ms", "median duration"),
        ("duration_p95_ms", "95th percentile duration"),
        ("approval_wait_p50_ms", "median approval wait"),
    ] {
        if let Some(ms) = v[key].as_f64() {
            parts.push(format!("{label} {:.0} s", ms / 1000.));
        }
    }
    join(&parts)
}

#[test]
fn facts_stay_within_the_limit_and_say_what_was_left_out() {
    let mut f = Facts::default();
    f.section("First", vec!["the outcome".into()]);
    f.section("Steps", (0..5000).map(|i| format!("step {i} ü")).collect());
    f.section("Later", vec!["x".into(); 3]);
    let Found {
        text, truncated, ..
    } = f.finish();
    assert!(truncated && text.len() <= MAX);
    assert!(text.starts_with("\nFirst:\n- the outcome"));
    assert!(text.contains("Left out because of size: Steps: "));
    let mut f = Facts::default();
    f.field("Inputs", &json!("word ".repeat(1000)), 100);
    assert!(f.finish().truncated);
    let mut f = Facts::default();
    f.section("Steps", vec!["done".into()]);
    let found = f.finish();
    assert_eq!((&*found.text, found.truncated), ("\nSteps:\n- done", false));
}

#[test]
fn only_links_written_here_are_supplied() {
    let mut f = Facts::default();
    let line = f.link("Load", "/x/exe_1".into());
    f.section("Runs", vec![line]);
    f.field("Summary", &json!("see [the status page](/x/exe_9)"), 500);
    // This one never reached the text.
    f.link("Older", "/x/exe_2".into());
    assert_eq!(f.finish().links, BTreeSet::from(["/x/exe_1".to_owned()]));
}

#[test]
fn steps_are_counted_by_how_they_ended() {
    let statuses =
        |all: &[&str]| json!(all.iter().map(|s| json!({"status":s})).collect::<Vec<_>>());
    let report = json!({
        "sections": statuses(&["succeeded", "failed", "timed_out", "skipped", "waiting"]),
        "header": {"unstarted_steps": statuses(&["not_run", "pending", "skipped"])}
    });
    assert_eq!(
        step_counts(&report),
        "8 in total, 1 succeeded, 2 failed, 1 running or waiting, 2 skipped, 2 not started"
    );
}

#[test]
fn a_label_and_value_that_form_a_credential_are_redacted() {
    let mut f = Facts::default();
    f.field("Outputs", &json!({"password":"hunter2","region":"eu"}), 500);
    f.field("password", &json!("hunter3"), 500);
    let text = f.finish().text;
    assert!(!text.contains("hunter") && text.contains("eu"), "{text}");
}

#[test]
fn costs_are_not_mistaken_for_credentials() {
    let line = measures(
        &json!({"runs":4,"failed":1,"total_usd":1.5,"summaries_usd":0.25,"duration_p50_ms":61000}),
    );
    let mut f = Facts::default();
    f.section("This period", vec![line.clone()]);
    assert!(f.finish().text.ends_with(&line), "{line}");
}
