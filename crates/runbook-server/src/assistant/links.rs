//! Model output may point only to application views. Even same-origin URLs
//! can approve a device or start a login flow.
use pulldown_cmark::{Event, Parser, Tag};

pub fn page(raw: &str) -> Option<&str> {
    if !super::tools::local(raw) {
        return None;
    }
    let path = raw.split(['?', '#']).next()?;
    if path == "/" {
        return Some(path);
    }
    let segments: Vec<_> = path[1..].split('/').collect();
    if segments.iter().any(|s| {
        matches!(*s, "" | "." | "..")
            || !s
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
    }) {
        return None;
    }
    let allowed = match segments.as_slice() {
        ["home" | "tasks" | "search" | "settings"]
        | ["settings", "security" | "organization"]
        | ["settings", "organization", "runner"]
        | ["x", _] => true,
        ["p", _]
        | [
            "p",
            _,
            "runbooks" | "settings" | "schedules" | "executions" | "agents" | "skills"
            | "functions" | "publish-proposals" | "receipts" | "webhooks" | "memory",
        ]
        | [
            "p",
            _,
            "runbooks" | "agents" | "functions" | "publish-proposals",
            _,
        ]
        | ["p", _, "runbooks", _, "editor" | "runs" | "versions"]
        | ["p", _, "git", "reviews", _]
        | ["p", _, "agents", "transcripts", _]
        | ["p", _, "functions", "create", _] => true,
        ["runner"] | ["runner", _] => true,
        ["runner", tail @ ..] => runner_page(tail) || runner_page(&tail[1..]),
        _ => false,
    };
    allowed.then_some(path)
}
fn runner_page(path: &[&str]) -> bool {
    matches!(
        path,
        ["overview"
            | "connections"
            | "models"
            | "environments"
            | "budgets"
            | "policy"
            | "agents"
            | "credentials"
            | "audit"
            | "proposals"
            | "vaults"
            | "costs"]
            | ["connections" | "environments" | "agents", _]
            | ["agents", _, _]
            | ["agents", _, "transcripts", _]
    )
}

// Parse whole messages, including reference links split across stream frames.
// Leave code examples intact. Never turn a model-supplied label into markup.
pub fn markdown(text: &str) -> String {
    // Removing an inner link can activate an enclosing link. Bound the
    // number of reparses for deeply nested adversarial input.
    let mut current = text.to_owned();
    for _ in 0..8 {
        let next = filter(&current);
        if next == current {
            return current;
        }
        current = next;
    }
    "Message omitted because it contains deeply nested links.".to_owned()
}
fn filter(text: &str) -> String {
    let parser = Parser::new(text);
    // Inline resolved destinations and discard their original definitions,
    // which could otherwise reactivate a removed link on a second parse.
    let mut edits: Vec<_> = parser
        .reference_definitions()
        .iter()
        .map(|(_, def)| (def.span.clone(), String::new()))
        .collect();
    for (event, span) in parser.into_offset_iter() {
        let replacement = match event {
            Event::Start(Tag::Link { dest_url, .. }) => {
                let label = text[span.clone()]
                    .strip_prefix('[')
                    .and_then(|s| s.split_once(']'))
                    .map_or("Open page", |(label, _)| label);
                let label = label.replace(['[', ']', '<', '>', '\\'], "");
                page(&dest_url).map_or_else(|| label.clone(), |path| format!("[{label}]({path})"))
            }
            Event::Start(Tag::Image { .. }) | Event::InlineHtml(_) | Event::Html(_) => {
                String::new()
            }
            _ => continue,
        };
        edits.push((span, replacement));
    }
    edits.sort_by_key(|(span, _)| span.start);
    let mut clean = String::new();
    let mut offset = 0;
    for (span, replacement) in edits {
        if span.start < offset {
            continue;
        }
        clean.push_str(&text[offset..span.start]);
        clean.push_str(&replacement);
        offset = span.end;
    }
    clean.push_str(&text[offset..]);
    clean
}

#[test]
fn markdown_targets_are_checked_after_parsing() {
    assert_eq!(
        markdown("[ok](/home?code=1) [bad](/device) [other][id]\n\n[id]: /oauth"),
        "[ok](/home) bad other\n\n"
    );
    let nested = markdown("[[a](/bad)](/device?user_code=ABCD)");
    assert_eq!(nested, "a");
    assert_eq!(markdown(&nested), nested);
    assert_eq!(markdown("`[example](/v1)`"), "`[example](/v1)`");
}
