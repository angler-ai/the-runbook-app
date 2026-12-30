//! Model output may point only to application views. Even same-origin URLs
//! can approve a device or start a login flow.
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use std::{collections::BTreeSet, ops::Range};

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
    settle(text, filter)
        .unwrap_or_else(|| "Message omitted because it contains deeply nested links.".to_owned())
}
/// Repeat an edit until it changes nothing.
fn settle(text: &str, edit: impl Fn(&str) -> String) -> Option<String> {
    // Removing an inner link can activate an enclosing link. Bound the
    // number of reparses for deeply nested adversarial input.
    let mut current = text.to_owned();
    for _ in 0..8 {
        let next = edit(&current);
        if next == current {
            return Some(current);
        }
        current = next;
    }
    None
}
fn filter(text: &str) -> String {
    let parser = Parser::new(text);
    let mut edits = definitions(&parser);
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
    apply(text, edits)
}

type Edit = (Range<usize>, String);
/// Inline resolved destinations and discard their original definitions,
/// which could otherwise reactivate a removed link on a second parse.
fn definitions(parser: &Parser<'_>) -> Vec<Edit> {
    parser
        .reference_definitions()
        .iter()
        .map(|(_, def)| (def.span.clone(), String::new()))
        .collect()
}
fn apply(text: &str, mut edits: Vec<Edit>) -> String {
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

/// A summary's text, or nothing if it nests links too deeply. A link stays
/// only when its target is exactly one of `supplied`. Every other link, and
/// every image, becomes its own words. Em dashes become commas.
pub fn summary(text: &str, supplied: &BTreeSet<String>) -> Option<String> {
    settle(text, |text| supplied_only(text, supplied))
}
fn supplied_only(text: &str, supplied: &BTreeSet<String>) -> String {
    // The web app reads tables, where a cell ends a code span.
    let parser = Parser::new_ext(text, Options::ENABLE_TABLES);
    let mut edits = definitions(&parser);
    // The outermost open link or image: its span, target, words and depth.
    let mut open: Option<(Range<usize>, Option<&String>, String, usize)> = None;
    let mut prose = Prose::default();
    let mut code = false;
    for (event, span) in parser.into_offset_iter() {
        if let Some((_, _, words, depth)) = &mut open {
            match event {
                Event::Start(_) => *depth += 1,
                Event::End(_) if *depth > 0 => *depth -= 1,
                Event::End(_) => {
                    let (span, target, words, _) = open.take().unwrap();
                    let words = words.replace(['[', ']', '<', '>', '\\', '`'], "");
                    // Words that are an address would still look like a link.
                    let target = target.filter(|_| !words.contains("://"));
                    let link = target.map(|path| format!("[{words}]({path})"));
                    edits.push((span, link.unwrap_or(words)));
                }
                Event::Text(t) | Event::Code(t) => words.push_str(&t),
                Event::SoftBreak | Event::HardBreak => words.push(' '),
                _ => {}
            }
            continue;
        }
        if let Event::Text(t) = &event {
            if !code {
                prose.push(text, t, span);
            }
            continue;
        }
        prose.end(&event, &mut edits);
        match event {
            Event::Start(Tag::Link { dest_url, .. }) => {
                open = Some((span, supplied.get(&*dest_url), String::new(), 0));
            }
            Event::Start(Tag::Image { .. }) => open = Some((span, None, String::new(), 0)),
            Event::Start(Tag::CodeBlock(_)) => code = true,
            Event::End(TagEnd::CodeBlock) => code = false,
            Event::InlineHtml(_) | Event::Html(_) => edits.push((span, String::new())),
            _ => {}
        }
    }
    apply(text, edits)
}

/// Neighboring text events as a reader sees them, outside code and links.
/// Escapes and entities split a word, so each character keeps its source.
#[derive(Default)]
struct Prose {
    chars: Vec<(char, Range<usize>)>,
    /// Something other than the start of a line comes before.
    follows: bool,
}
impl Prose {
    fn push(&mut self, source: &str, text: &str, span: Range<usize>) {
        let same = source[span.clone()] == *text;
        self.chars.extend(text.char_indices().map(|(i, c)| {
            let at = span.start + i;
            (
                c,
                if same {
                    at..at + c.len_utf8()
                } else {
                    span.clone()
                },
            )
        }));
    }
    fn end(&mut self, next: &Event<'_>, edits: &mut Vec<Edit>) {
        let inline = |tag: TagEnd| {
            matches!(
                tag,
                TagEnd::Emphasis | TagEnd::Strong | TagEnd::Link | TagEnd::Image
            )
        };
        let (follows, last) = match next {
            Event::Start(tag) if !inline(tag.to_end()) => (false, ""),
            Event::End(tag) if !inline(*tag) => (false, ""),
            Event::SoftBreak | Event::HardBreak => (false, ","),
            _ => (true, ", "),
        };
        self.addresses(edits);
        self.dashes(last, edits);
        self.chars.clear();
        self.follows = follows;
    }
    fn span(&self, range: Range<usize>) -> Range<usize> {
        self.chars[range.start].1.start..self.chars[range.end - 1].1.end
    }
    /// Web pages and terminals make links of bare addresses. Without a scheme
    /// or `www.` they stay plain text.
    fn addresses(&self, edits: &mut Vec<Edit>) {
        let starts = |at: usize, word: &str| {
            let found = self.chars[at..].iter().map(|(c, _)| c.to_ascii_lowercase());
            found.take(word.len()).eq(word.chars())
        };
        for at in 0..self.chars.len() {
            if starts(at, "://") {
                let scheme = self.chars[..at].iter().rev();
                let scheme = scheme
                    .take_while(|(c, _)| c.is_ascii_alphanumeric() || "+-.".contains(*c))
                    .count();
                edits.push((self.span(at - scheme..at + 3), String::new()));
            } else if starts(at, "www.") && (at == 0 || !self.chars[at - 1].0.is_alphanumeric()) {
                edits.push((self.span(at..at + 4), String::new()));
            }
        }
    }
    /// `last` replaces a dash that nothing in this text follows.
    fn dashes(&self, last: &str, edits: &mut Vec<Edit>) {
        const DASH: char = '\u{2014}';
        let char = |at: usize| self.chars.get(at).map(|(c, _)| *c);
        let mut at = 0;
        while at < self.chars.len() {
            if char(at) != Some(DASH) {
                at += 1;
                continue;
            }
            let spaces = self.chars[..at].iter().rev();
            let from = at - spaces.take_while(|(c, _)| *c == ' ').count();
            let rest = self.chars[at..].iter();
            let to = at + rest.take_while(|(c, _)| matches!(c, ' ' | &DASH)).count();
            let before = from.checked_sub(1).and_then(char);
            let new = match (before, char(to)) {
                (None, _) if !self.follows => "",
                (_, None) => last,
                (Some(a), Some(b)) if to - from == 1 && a.is_numeric() && b.is_numeric() => " to ",
                (Some('.' | ',' | ';' | ':' | '!' | '?'), _) => " ",
                _ => ", ",
            };
            edits.push((self.span(from..to), new.into()));
            at = to;
        }
    }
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

#[test]
fn a_summary_links_only_to_supplied_pages() {
    let supplied = BTreeSet::from(["/x/exe_1".to_owned(), "/p/prj_1/runbooks/rb_1".to_owned()]);
    for (input, expected) in [
        // Supplied paths, written in each way.
        ("[Load](/x/exe_1) failed.", "[Load](/x/exe_1) failed."),
        (
            "[Load][1] failed.\n\n[1]: /x/exe_1",
            "[Load](/x/exe_1) failed.\n\n",
        ),
        (
            "[Load] failed.\n\n[load]: </x/exe_1> \"Open\"",
            "[Load](/x/exe_1) failed.\n\n",
        ),
        (
            "- **[Load](/x/exe_1)**: [Book](/p/prj_1/runbooks/rb_1)",
            "- **[Load](/x/exe_1)**: [Book](/p/prj_1/runbooks/rb_1)",
        ),
        // Pages that exist in the app but were not supplied, and invented ones.
        ("[Load](/x/exe_2) and [Home](/home)", "Load and Home"),
        (
            "The run is [Payments](/runs/payments-release).",
            "The run is Payments.",
        ),
        ("[Load][1]\n\n[1]: /runs/nightly", "Load\n\n"),
        // A supplied path with something added.
        ("[Load](/x/exe_1/) [Load](/x/exe_12)", "Load Load"),
        (
            "[Load](/x/exe_1?next=/device) [Load](/x/exe_1#a)",
            "Load Load",
        ),
        ("[Load](/x/exe_1/../../device) [Load](x/exe_1)", "Load Load"),
        ("[Load](/X/exe_1) [Load](//x/exe_1)", "Load Load"),
        // Other schemes and hosts.
        (
            "[a](javascript:alert(1)) [b](JAVASCRIPT:alert(1)) [c](data:text/html,x)",
            "a b c",
        ),
        (
            "[a](//evil.example/x/exe_1) [b](HTTPS://evil.example)",
            "a b",
        ),
        ("[a](java&#115;cript:x) [b](\\/\\/evil.example)", "a b"),
        ("[a](https://app.example/x/exe_1)", "a"),
        // Nested brackets, links in links and images.
        ("[a [b] c](/bad)", "a b c"),
        ("[a [b] c](/x/exe_1)", "[a b c](/x/exe_1)"),
        ("[[a](/bad)](/device)", "a"),
        ("[[a](/bad)](/x/exe_1)", "[a](/x/exe_1)"),
        ("![Chart](https://evil.example/p.png)", "Chart"),
        ("![Load](/x/exe_1)", "Load"),
        (
            "[![Chart](//evil.example/p.png)](/x/exe_1)",
            "[Chart](/x/exe_1)",
        ),
        ("[http://evil.example](/x/exe_1)", "evil.example"),
        // Autolinks, bare addresses and HTML.
        (
            "See <http://evil.example/login>.",
            "See evil.example/login.",
        ),
        ("See <JavaScript:alert(1)>.", "See JavaScript:alert(1)."),
        (
            "See HTTPS://evil.example/a_b?c=d&e now",
            "See evil.example/a_b?c=d&e now",
        ),
        (
            "See (www.evil.example), http\\://evil.example",
            "See (evil.example), evil.example",
        ),
        ("See http&#58;//evil.example", "See evil.example"),
        ("hthttp://tp://evil.example", "evil.example"),
        ("<a href=\"/x/exe_1\">Load</a>", "Load"),
        // Code stays as written. A table cell ends a code span.
        (
            "`[a](/bad) http://evil.example`",
            "`[a](/bad) http://evil.example`",
        ),
        (
            "```\n[a](/bad) \u{2014} www.b.example\n```",
            "```\n[a](/bad) \u{2014} www.b.example\n```",
        ),
        ("|a|b|\n|-|-|\n|`c|[d](/bad)`|", "|a|b|\n|-|-|\n|`c|d`|"),
    ] {
        let got = summary(input, &supplied);
        assert_eq!(got.as_deref(), Some(expected), "{input}");
    }
    assert_eq!(
        summary("[a](/x/exe_1)", &BTreeSet::new()).as_deref(),
        Some("a")
    );
}
#[test]
fn a_summary_has_no_em_dashes_outside_code_and_links() {
    let supplied = BTreeSet::from(["/x/exe_1".to_owned()]);
    for (input, expected) in [
        (
            "It failed \u{2014} the disk was full.",
            "It failed, the disk was full.",
        ),
        ("It failed\u{2014}twice", "It failed, twice"),
        (
            "**Failed** \u{2014} disk &mdash; full",
            "**Failed**, disk, full",
        ),
        ("Disk \u{2014} **full**", "Disk, **full**"),
        (
            "Rows 5\u{2014}10 failed. \u{2014} Ada",
            "Rows 5 to 10 failed. Ada",
        ),
        ("- \u{2014} one\n- two \u{2014}\n", "- one\n- two\n"),
        ("one \u{2014}\ntwo", "one,\ntwo"),
        (
            "`a \u{2014} b` [c \u{2014} d](/x/exe_1)",
            "`a \u{2014} b` [c \u{2014} d](/x/exe_1)",
        ),
        ("[c \u{2014} d](/bad)", "c, d"),
    ] {
        let got = summary(input, &supplied);
        assert_eq!(got.as_deref(), Some(expected), "{input}");
    }
}
