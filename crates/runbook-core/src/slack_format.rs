//! Slack Markdown replies with stable legacy section rendering for in-flight deliveries.
mod chart;
mod rich;
use regex::Regex;
pub use rich::{Message, reply_messages, rich_messages};
use std::sync::LazyLock;
// Markdown can escape punctuation with a backslash, and Slack hides it.
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:\w|\\?[_.%+-])+\\?@(?:\w|\\?[_.-])+\\?\.[a-z]{2,}").unwrap()
});
static PHONE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\?\+[0-9](?:[0-9 ]|\\?[.()-]){7,}[0-9]|(?:\b1(?: |\\?[-.])?)?(?:\\?\([0-9]{3}\\?\)(?: |\\?[-.])?|\b[0-9]{3}(?: |\\?[-.]))[0-9]{3}(?: |\\?[-.])[0-9]{4}\b").unwrap()
});
static INLINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"`[^`]*`|\[([^\]\n]+)\]\((https?://[^\s|<>]+)\)|(?i)@(channel|here|everyone)\b")
        .unwrap()
});

fn broadcast(line: &str, m: regex::Match<'_>) -> bool {
    let before = &line[..m.start()];
    let after = &line[m.end()..];
    !before.ends_with(|ch: char| ch.is_alphanumeric() || "_./+-".contains(ch))
        && !after.starts_with(['-', '/'])
        && !after
            .strip_prefix('.')
            .is_some_and(|s| s.starts_with(char::is_alphanumeric))
}

fn inline(line: &str) -> String {
    INLINE
        .replace_all(line, |c: &regex::Captures| {
            let m = c.get(0).unwrap();
            if let Some(url) = c.get(2) {
                let link = format!("<{}|{}>", url.as_str(), &c[1]);
                // Overlong links must be splittable as ordinary text.
                if link.chars().count() <= 2980 {
                    return link;
                }
            } else if let Some(name) = c.get(3)
                && broadcast(line, m)
            {
                return format!("@\u{200b}{}", name.as_str());
            }
            m.as_str().to_owned()
        })
        .into_owned()
}

pub fn slack_messages(markdown: &str, run_url: &str, redact: bool) -> Vec<String> {
    sections(&escape(markdown.trim(), redact), run_url, 5)
}

fn escape(markdown: &str, redact: bool) -> String {
    let text = if redact {
        redacted(markdown)
    } else {
        markdown.to_owned()
    };
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn redacted(markdown: &str) -> String {
    let mut text = markdown.to_string();
    text = EMAIL.replace_all(&text, "[email removed]").into_owned();
    let mut clean = String::new();
    let mut last = 0;
    for m in PHONE.find_iter(&text) {
        let prefix = &text[..m.start()];
        let digits = m.as_str().chars().filter(char::is_ascii_digit).count();
        if !(8..=15).contains(&digits)
            || prefix.ends_with(['#', '$'])
            || prefix.to_ascii_lowercase().ends_with("order ")
        {
            continue;
        }
        clean.push_str(&text[last..m.start()]);
        clean.push_str("[phone removed]");
        last = m.end();
    }
    clean.push_str(&text[last..]);
    clean
}

fn sections(text: &str, run_url: &str, max_parts: usize) -> Vec<String> {
    let mut code = false;
    let mut table = false;
    let mut rendered = String::new();
    for line in text.lines() {
        let row = !code && line.trim().starts_with('|');
        if row != table {
            rendered.push_str("```\n");
            table = row;
        }
        if line.trim_start().starts_with("```") {
            code = !code;
            rendered.push_str("```\n");
            continue;
        }
        if code || table {
            rendered.push_str(line)
        } else {
            let line = inline(line).replace("**", "*");
            if let Some(title) = line
                .trim_start_matches('#')
                .strip_prefix(' ')
                .filter(|_| line.starts_with('#'))
            {
                rendered.push_str(&format!("*{title}*"));
            } else if let Some(item) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) {
                rendered.push_str("• ");
                rendered.push_str(item)
            } else {
                rendered.push_str(&line)
            }
        }
        rendered.push('\n');
    }
    let mut rest = rendered.trim_end();
    let mut parts = vec![];
    let mut open = false;
    while !rest.is_empty() && parts.len() < max_parts {
        let mut chunk = if open {
            "```\n".to_string()
        } else {
            String::new()
        };
        let limit = if parts.len() + 1 == max_parts {
            2980usize.saturating_sub(run_url.chars().count()).max(16)
        } else {
            2980
        };
        let mut end = rest
            .char_indices()
            .nth(limit)
            .map_or(rest.len(), |(i, _)| i);
        if end < rest.len() {
            let prefix = &rest[..end];
            // An early paragraph break must not hide a later line or word break.
            if let Some(i) = ["\n\n", "\n", " "]
                .iter()
                .find_map(|gap| prefix.rfind(gap).filter(|i| *i > end / 2))
            {
                end = i + 1
            }
            // Only generated links have literal angle brackets.
            if let Some(i) = rest[..end].rfind('<')
                && !rest[i..end].contains('>')
            {
                end = i;
            }
            if let Some(i) = rest[..end].rfind('&')
                && !rest[i..end].contains(';')
            {
                end = i;
            }
            while rest[..end].ends_with('`') && rest[end..].starts_with('`') && end > 1 {
                end -= 1;
            }
        }
        let (piece, next) = rest.split_at(end);
        open ^= piece.matches("```").count() % 2 != 0;
        chunk.push_str(piece);
        if open {
            chunk.push_str("\n```")
        }
        if parts.len() + 1 == max_parts && !next.is_empty() {
            chunk.push_str(&format!("\n<{run_url}|Open run>"))
        }
        parts.push(chunk);
        rest = next;
    }
    parts
}
