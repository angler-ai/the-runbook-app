use super::{chart, escape, sections};
use regex::Regex;
use serde_json::{Value, json};
use std::{ops::Range, sync::LazyLock};

#[derive(Default)]
pub struct Message {
    pub blocks: Vec<Value>,
    pub sections: Vec<String>,
    pub text: String,
}
impl Message {
    pub fn mask_contacts(&mut self) {
        fn mask(v: &mut Value) {
            match v {
                Value::String(s) => *s = super::redacted(s),
                Value::Array(a) => a.iter_mut().for_each(mask),
                Value::Object(o) => o.values_mut().for_each(mask),
                _ => {}
            }
        }
        self.blocks.iter_mut().for_each(mask);
        for s in self.sections.iter_mut().chain([&mut self.text]) {
            *s = super::redacted(s);
        }
    }

    pub fn legacy(text: String) -> Self {
        Self {
            sections: vec![text.clone()],
            text,
            blocks: vec![],
        }
    }
}

// Inline code as CommonMark pairs it: a run of backticks closes only on a run
// of the same length, and a backslash hides a backtick outside code.
fn code_spans(line: &str) -> Vec<Range<usize>> {
    let bytes = line.as_bytes();
    let run = |at: usize| bytes[at..].iter().take_while(|b| **b == b'`').count();
    let mut spans = vec![];
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'\\' => at += 2,
            b'`' => {
                let open = run(at);
                let mut end = at + open;
                while end < bytes.len() {
                    let close = run(end);
                    if close == open {
                        break;
                    }
                    end += close.max(1);
                }
                if end < bytes.len() {
                    spans.push(at..end + open);
                    at = end + open;
                } else {
                    at += open;
                }
            }
            _ => at += 1,
        }
    }
    spans
}

pub(super) fn safe(s: &str, redact: bool) -> String {
    static BROADCAST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)https?://(?:[^\s<>|)&`]|&amp;)+|@(channel|here|everyone)\b").unwrap()
    });
    escape(s, redact)
        .split_inclusive('\n')
        .map(|line| {
            let code = code_spans(line);
            BROADCAST.replace_all(line, |c: &regex::Captures| {
                let m = c.get(0).unwrap();
                if let Some(name) = c.get(1)
                    && super::broadcast(line, m)
                    && !code.iter().any(|span| span.contains(&m.start()))
                {
                    format!("@\u{200b}{}", name.as_str())
                } else {
                    m.as_str().to_owned()
                }
            })
        })
        .collect()
}

// Slack decodes entities in prose, but shows them as written in code and
// charts. Break up anything that could still be read as a mention or a link.
pub(super) fn literal(s: &str) -> String {
    static CONTROL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<([!@#][a-z0-9]|[a-z][a-z0-9+.-]*:)").unwrap());
    let s = s
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    CONTROL.replace_all(&s, "<\u{200b}$1").into_owned()
}

fn literal_code(markdown: &str) -> String {
    static QUOTE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\s*(?:&gt;(?:\s+|$))+").unwrap());
    let mut code = false;
    let mut result = String::with_capacity(markdown.len());
    for line in markdown.split_inclusive('\n') {
        let fence = line.trim_start().starts_with("```");
        code ^= fence;
        if fence || code {
            result.push_str(&literal(line));
        } else {
            let line = QUOTE.replace(line, |c: &regex::Captures| c[0].replace("&gt;", ">"));
            let mut last = 0;
            for span in code_spans(&line) {
                result.push_str(&line[last..span.start]);
                result.push_str(&literal(&line[span.clone()]));
                last = span.end;
            }
            result.push_str(&line[last..]);
        }
    }
    result
}

fn inline(s: &str) -> String {
    // Check destinations separately so emphasis cannot hide a link.
    static LINKS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\]\(https?://[^\s<>|)]+\)|\]").unwrap());
    let s = LINKS.replace_all(s, |c: &regex::Captures| {
        let m = c.get(0).unwrap();
        if m.as_str() == "]" && s[m.end()..].trim_start().starts_with(['(', ':', '[']) {
            "]\u{200b}".to_owned()
        } else {
            m.as_str().to_owned()
        }
    });
    static TOKENS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"`+[^`]*`+|\\\*|\*{2,}|\*([^*\s](?:[^*]*[^*\s])?)\*").unwrap()
    });
    let s = TOKENS.replace_all(&s, |c: &regex::Captures| {
        c.get(1)
            .map_or_else(|| c[0].to_string(), |bold| format!("**{}**", bold.as_str()))
    });
    if let Some(item) = s.trim_start().strip_prefix("• ") {
        format!("{}- {item}", &s[..s.len() - s.trim_start().len()])
    } else {
        s.into_owned()
    }
}

fn table_start(line: &str, next: Option<&str>) -> bool {
    line.contains('|')
        && next.is_some_and(|s| {
            s.contains('|')
                && s.trim().trim_matches('|').split('|').all(|col| {
                    let separator = col.trim().trim_matches(':');
                    !separator.is_empty() && separator.bytes().all(|b| b == b'-')
                })
        })
}

// Fallback sections have a smaller text budget. Keep table rows together
// and repeat the header without changing the number of chat.postMessage calls.
fn fallback_sections(text: &str, url: &str, limit: usize) -> Vec<String> {
    let mut result = Vec::new();
    let mut prose = String::new();
    let mut lines = text.lines().peekable();
    let mut code = false;
    while let Some(line) = lines.next() {
        if line.trim_start().starts_with("```") {
            code = !code;
        }
        if code || !table_start(line, lines.peek().copied()) {
            prose.push_str(line);
            prose.push('\n');
            continue;
        }
        result.extend(sections(&prose, url, 49));
        prose.clear();
        let header = format!("```\n{line}\n{}\n", lines.next().unwrap());
        let mut chunk = header.clone();
        let mut chars = chunk.chars().count();
        while let Some(row) = lines.next_if(|r| r.contains('|')) {
            let size = row.chars().count() + 1;
            if chars + size > 2997 {
                if chunk.len() == header.len() {
                    return vec![format!("<{url}|Open run>")];
                }
                // A very wide header can leave room for only one row.
                // Keep the table without repeating it past the block limit.
                if result.len() + 1 >= limit {
                    return sections(text, url, limit);
                }
                result.push(format!("{chunk}```"));
                chunk.clone_from(&header);
                chars = header.chars().count();
                if chars + size > 2997 {
                    return vec![format!("<{url}|Open run>")];
                }
            }
            chunk.push_str(row);
            chunk.push('\n');
            chars += size;
        }
        if chars > 2997 {
            return vec![format!("<{url}|Open run>")];
        }
        result.push(format!("{chunk}```"));
    }
    result.extend(sections(&prose, url, 49));
    if result.len() <= limit {
        return result;
    }
    // Many small tables can exhaust the block budget long before the
    // character limit. Pack complete sections together without moving text
    // to another message (part IDs must stay stable across format retries).
    let mut packed: Vec<String> = Vec::new();
    for section in result {
        if let Some(last) = packed.last_mut()
            && last.chars().count() + 1 + section.chars().count() <= 3000
        {
            last.push('\n');
            last.push_str(&section);
        } else {
            packed.push(section);
        }
    }
    if packed.len() > limit {
        return sections(text, url, limit);
    }
    packed
}

#[derive(Default)]
struct Page {
    message: Message,
    markdown: String,
    fallback: String,
    chars: usize,
    charts: usize,
}

impl Page {
    fn flush(&mut self) {
        if !self.markdown.trim().is_empty() {
            self.message
                .blocks
                .push(json!({"type":"markdown","text":literal_code(self.markdown.trim_end())}));
        }
        self.markdown.clear();
    }
    fn append(&mut self, s: &str, notify: bool) {
        self.chars += s.chars().count();
        self.markdown.push_str(s);
        self.fallback.push_str(s);
        if notify {
            self.message.text.push_str(s);
        }
    }
    fn finish(mut self, url: &str, tagged: bool) -> Message {
        self.flush();
        self.message.sections = fallback_sections(&self.fallback, url, 49 - usize::from(tagged));
        // Follow-ups read top-level text. Include the whole page and chart
        // tables within chat.postMessage's 40,000-character limit.
        self.message.text = self.message.text.trim().chars().take(40000).collect();
        if self.message.text.is_empty() {
            self.message.text = format!("Open run {url}");
        }
        self.message
    }
}

struct Pages<'a> {
    tagged: bool,
    url: &'a str,
    done: Vec<Message>,
    page: Page,
}

// A single oversized line can cross a page boundary inside a link or entity.
fn split_line(line: &str, available: usize) -> usize {
    static ATOMIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\[[^\]\n]+\]\(https?://[^\s<>|)]+\)|https?://[^\s<>|)]+|&(?:amp|lt|gt);")
            .unwrap()
    });
    let end = line
        .char_indices()
        .nth(available)
        .map_or(line.len(), |(i, _)| i);
    ATOMIC
        .find_iter(line)
        .take_while(|m| m.start() < end)
        .find(|m| m.end() > end)
        .map_or(end, |m| m.start())
}

impl Pages<'_> {
    fn room(&self) -> usize {
        let reserve = if self.done.len() == 4 {
            self.url.chars().count() + 20
        } else {
            0
        };
        12000usize.saturating_sub(self.page.chars + reserve)
    }
    fn next(&mut self) -> bool {
        if self.done.len() == 4 {
            self.page
                .append(&format!("\n[Open run]({})", self.url), true);
            return false;
        }
        self.done.push(
            std::mem::take(&mut self.page).finish(self.url, self.tagged && self.done.is_empty()),
        );
        true
    }
    // A table header and a code fence are repeated only on continuation pages.
    fn lines(&mut self, header: &str, body: &[String], close: &str, notify: bool) -> bool {
        let table = !header.is_empty() && close.is_empty();
        let overhead = header.chars().count() + close.chars().count();
        let first = body.first().map_or(0, |s| s.chars().count());
        if self.page.chars > 0 && overhead + first > self.room() && !self.next() {
            return false;
        }
        if overhead >= self.room() || (table && first + overhead > self.room()) {
            self.page
                .append(&format!("\n[Open run]({})", self.url), true);
            return false;
        }
        self.page.append(header, notify);
        for line in body {
            let mut rest = line.as_str();
            let mut len = rest.chars().count();
            while len + close.len() > self.room() {
                let available = self
                    .room()
                    .saturating_sub(close.len() + usize::from(!close.is_empty()));
                if len + overhead > 12000 && available > 0 && !table {
                    let end = split_line(rest, available);
                    if end == 0 && self.page.chars == header.chars().count() {
                        // A single link is too large even for an empty page.
                        self.page.append(close, notify);
                        self.page
                            .append(&format!("\n[Open run]({})", self.url), true);
                        return false;
                    }
                    self.page.append(&rest[..end], notify);
                    if end > 0 && !close.is_empty() {
                        self.page.append("\n", notify);
                    }
                    len -= rest[..end].chars().count();
                    rest = &rest[end..];
                }
                self.page.append(close, notify);
                if !self.next() {
                    return false;
                }
                if overhead >= self.room() || (table && len + overhead > self.room()) {
                    self.page
                        .append(&format!("\n[Open run]({})", self.url), true);
                    return false;
                }
                self.page.append(header, notify);
            }
            self.page.append(rest, notify);
        }
        self.page.append(close, notify);
        true
    }
    fn prose(&mut self, text: &str) -> bool {
        let mut lines = text.lines().peekable();
        while let Some(line) = lines.next() {
            if table_start(line, lines.peek().copied()) {
                let header = format!("{}\n{}\n", inline(line), inline(lines.next().unwrap()));
                let mut rows = vec![];
                while let Some(row) = lines.next_if(|r| r.contains('|')) {
                    rows.push(format!("{}\n", inline(row)));
                }
                if !self.lines(&header, &rows, "", true) {
                    return false;
                }
            } else if !self.lines("", &[format!("{}\n", inline(line))], "", true) {
                return false;
            }
        }
        true
    }
    fn chart(&mut self, mut chart: chart::Chart) -> bool {
        if self.page.charts < 2
            && let Some(block) = chart.block.take()
        {
            self.page.flush();
            self.page.message.blocks.push(block);
            self.page.charts += 1;
            self.page.message.text.push_str(&chart.table);
            self.page.fallback.push_str(&chart.table);
            true
        } else {
            self.prose(&chart.table)
        }
    }
}

fn fence(line: &str) -> Option<&'static str> {
    ["```", "~~~"]
        .into_iter()
        .find(|marker| line.trim_start().starts_with(marker))
}

pub fn rich_messages(markdown: &str, url: &str, redact: bool) -> Vec<Message> {
    reply_messages(markdown, url, redact, false)
}

/// Reserve a section on the first message for server-supplied sender tags.
/// Each message also has room for a final feedback row.
pub fn reply_messages(markdown: &str, url: &str, redact: bool, tagged: bool) -> Vec<Message> {
    let mut pages = Pages {
        tagged,
        url,
        done: vec![],
        page: Page::default(),
    };
    // Slack may end a line at a lone carriage return.
    let markdown = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines = markdown.trim().lines().peekable();
    while let Some(line) = lines.next() {
        if let Some(marker) = fence(line) {
            // A backtick here would stop Slack from reading this as a fence.
            let lang = line.trim()[marker.len()..].replace('`', "");
            let raw = lines
                .by_ref()
                .take_while(|s| !s.trim_start().starts_with(marker))
                .collect::<Vec<_>>()
                .join("\n");
            let chart = lang.trim() == "chart";
            if chart && let Some(parsed) = chart::parse(&raw, redact) {
                if !pages.chart(parsed) {
                    break;
                }
                continue;
            }
            let header = if chart {
                "```json\n".into()
            } else {
                format!("```{}\n", escape(&lang, redact))
            };
            let rows = escape(&raw, redact)
                .lines()
                .map(|l| {
                    // Inside a ~~~ fence, this would close the code early.
                    let shield = if l.trim_start().starts_with("```") {
                        "\u{200b}"
                    } else {
                        ""
                    };
                    format!("{shield}{l}\n")
                })
                .collect::<Vec<_>>();
            if !pages.lines(&header, &rows, "```\n", !chart) {
                break;
            }
        } else {
            let mut prose = format!("{line}\n");
            while let Some(line) = lines.next_if(|s| fence(s).is_none()) {
                prose.push_str(line);
                prose.push('\n');
            }
            if !pages.prose(&safe(&prose, redact)) {
                break;
            }
        }
    }
    let last = pages.page.finish(url, tagged && pages.done.is_empty());
    if !last.blocks.is_empty() {
        pages.done.push(last);
    }
    pages.done
}
