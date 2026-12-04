//! Documentation compiled from the same checkout as the server.
use flate2::read::DeflateDecoder;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, io::Read, sync::OnceLock};

static PAGES: OnceLock<Vec<Page>> = OnceLock::new();

#[derive(Deserialize)]
struct Page {
    path: String,
    title: String,
    description: String,
    markdown: String,
}

#[derive(Debug, Serialize)]
pub struct Hit<'a> {
    pub path: &'a str,
    pub title: &'a str,
    pub snippet: String,
}

fn pages() -> &'static [Page] {
    PAGES.get_or_init(|| {
        let bytes = include_bytes!(concat!(env!("OUT_DIR"), "/docs.deflate"));
        let mut json = Vec::new();
        DeflateDecoder::new(bytes.as_slice())
            .read_to_end(&mut json)
            .expect("the generated documentation bundle is valid deflate");
        serde_json::from_slice(&json).expect("the generated documentation bundle is valid JSON")
    })
}

fn terms(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
}

/// Rank by distinct matched terms, weighting titles and paths over
/// descriptions and body text. The page path breaks ties deterministically.
pub fn search(query: &str) -> Vec<Hit<'static>> {
    let query = query.to_lowercase();
    let query: BTreeSet<_> = terms(&query).collect();
    if query.is_empty() {
        return Vec::new();
    }
    let count = |text: &str| {
        terms(&text.to_lowercase())
            .filter(|term| query.contains(term))
            .collect::<BTreeSet<_>>()
            .len()
    };
    let mut matches: Vec<_> = pages()
        .iter()
        .filter_map(|page| {
            let title = count(&page.title);
            let path = count(&page.path);
            let description = count(&page.description);
            let score = 8 * title + 4 * path + 2 * description + count(&page.markdown);
            (score > 0).then_some((score, page, title + path + description > 0))
        })
        .collect();
    matches.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));
    matches
        .into_iter()
        .take(10)
        .map(|(_, page, matched_metadata)| {
            let snippet = if matched_metadata {
                &page.description
            } else {
                page.markdown
                    .lines()
                    .map(|line| (count(line), line))
                    .max_by_key(|(score, _)| *score)
                    .map_or(page.description.as_str(), |(_, line)| line)
            };
            Hit {
                path: &page.path,
                title: &page.title,
                snippet: snippet.trim().chars().take(220).collect(),
            }
        })
        .collect()
}

/// Paths are bundle keys. They are never resolved against a file system.
pub fn read(path: &str, section: Option<&str>) -> Option<&'static str> {
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".md").unwrap_or(path);
    let path = if path.is_empty() { "index" } else { path };
    let page = pages().iter().find(|page| page.path == path)?;
    match section {
        Some(heading) => read_section(&page.markdown, heading.trim()),
        None => Some(&page.markdown),
    }
}

fn read_section<'a>(markdown: &'a str, section: &str) -> Option<&'a str> {
    let want = section.trim_matches('`').to_lowercase();
    let mut fence = None;
    let mut found = None;
    let mut offset = 0;
    for line in markdown.split_inclusive('\n') {
        let text = line.trim_start_matches(' ');
        let start = offset;
        offset += line.len();
        if line.len() - text.len() > 3 {
            continue;
        }
        if let Some(marker) = text.chars().next().filter(|c| ['`', '~'].contains(c)) {
            let run = text.chars().take_while(|c| *c == marker).count();
            if run >= 3 {
                if fence.is_none() {
                    fence = Some((marker, run));
                } else if fence
                    .is_some_and(|(m, n)| m == marker && run >= n && text[run..].trim().is_empty())
                {
                    fence = None;
                }
                continue;
            }
        }
        if fence.is_some() {
            continue;
        }
        let level = text.bytes().take_while(|b| *b == b'#').count();
        if !(1..=6).contains(&level) || !text[level..].starts_with([' ', '\t']) {
            continue;
        }
        if let Some((previous, begin)) = found {
            if level <= previous {
                return Some(&markdown[begin..start]);
            }
        } else {
            let heading = text[level..].trim();
            let without_hashes = heading.trim_end_matches('#');
            let heading = if without_hashes.ends_with([' ', '\t']) {
                without_hashes.trim_end()
            } else {
                heading
            };
            if heading.trim_matches('`').to_lowercase() == want {
                found = Some((level, start));
            }
        }
    }
    found.map(|(_, begin)| &markdown[begin..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reading_a_heading_keeps_subheadings_and_ignores_fenced_headings() {
        let md = "# Page\n## Setup\n~~~txt\n## Not a heading\n~~~\n### Options\nFlags.\n## End\n";
        assert_eq!(
            read_section(md, "setup"),
            Some("## Setup\n~~~txt\n## Not a heading\n~~~\n### Options\nFlags.\n")
        );
        assert_eq!(read_section(md, "Not a heading"), None);
    }
}
