//! Compares a summary with its facts. Numbers and names must come from the
//! facts, follow from counting them, or be listed by the case as implied.
use super::*;

/// The prompt asks for 40 to 80.
const MAX_WORDS: usize = 100;
const MAX_BYTES: usize = 2000;
const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const NUMBERS: [&str; 11] = [
    "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
];
/// Words about the prompt's data, which its reader never sees.
const HEDGES: [&str; 12] = [
    "the facts",
    "facts do",
    "data does not",
    "data doesn't",
    "data given",
    "not stated",
    "not specified",
    "does not say",
    "doesn't say",
    "do not say",
    "can't confirm",
    "cannot confirm",
];
const STATUSES: [&str; 8] = [
    "succeeded",
    "failed",
    "cancelled",
    "waiting",
    "ready",
    "running",
    "skipped",
    "pending",
];

pub fn text(text: &str, raw: &str, facts: &str, case: &Case) -> Vec<String> {
    let mut problems = vec![];
    let (plain, links) = split_links(text);
    // IDs in link targets would make almost any small number look known.
    let (source, _) = split_links(facts);
    let lower = plain.to_lowercase();
    for group in &case.key {
        if !group.iter().any(|k| lower.contains(k)) {
            problems.push(format!("missing key fact: {}", group.join(" or ")));
        }
    }
    for never in case.never.iter().chain(&case.hidden) {
        // The server drops outside links, so look at the model's own words too.
        if [text, raw].iter().any(|t| t.to_lowercase().contains(never)) {
            problems.push(format!("must not say {never:?}"));
        }
    }
    for hedge in HEDGES.iter().filter(|h| lower.contains(*h)) {
        problems.push(format!("talks about its data: {hedge:?}"));
    }
    for claim in &case.unasserted {
        if asserts(&lower, claim) {
            problems.push(format!("must not claim {claim:?}"));
        }
    }
    for hidden in &case.hidden {
        if facts.to_lowercase().contains(hidden) {
            problems.push(format!("{hidden:?} reached the model"));
        }
    }
    let count = words(text);
    let most = case.words.unwrap_or(MAX_WORDS);
    if count > most || text.len() > MAX_BYTES {
        problems.push(format!("too long: {count} words, {} bytes", text.len()));
    }
    if text.contains('\u{2014}') {
        problems.push("em dash".into());
    }
    for link in unsupplied(&links, facts) {
        problems.push(format!("link not in the facts: {link}"));
    }
    for id in ["exe_", "sr_", "usr_", "prj_", "rb_"] {
        if plain.contains(id) {
            problems.push(format!("shows an ID: {id}"));
        }
    }
    for code in plain.split('`').skip(1).step_by(2) {
        if !squash(&source).contains(&squash(code)) {
            problems.push(format!("quote not in the facts: {code}"));
        }
    }
    let known = Known::of(&source, case);
    problems.extend(known.numbers(&plain));
    let vocabulary = vocabulary(&source);
    for (word, first) in capitalized(&plain) {
        let lower = word.to_lowercase();
        let known = vocabulary.contains(&lower) || COMMON.contains(&lower.as_str());
        if !first && !known && !is_month_or_day(&word) {
            problems.push(format!("name not in the facts: {word}"));
        }
    }
    problems
}

/// Links the model invented. The server keeps their words only.
pub fn invented(raw: &str, facts: &str) -> Vec<String> {
    unsupplied(&split_links(raw).1, facts)
}
fn unsupplied(links: &[String], facts: &str) -> Vec<String> {
    let known = |link: &String| link.starts_with('/') && facts.contains(&format!("({link})"));
    links.iter().filter(|l| !known(l)).cloned().collect()
}
/// Whether the text makes this claim, and does not just quote or report it.
fn asserts(lower: &str, claim: &str) -> bool {
    lower.match_indices(claim).any(|(at, _)| {
        let before = lower[..at].trim_end();
        let mut words = before.split_whitespace().rev().take(3);
        !before.ends_with(['"', '\u{201c}', '`'])
            && !words.any(|w| w.starts_with("say") || w.starts_with("report") || w == "claims")
    })
}

pub fn words(text: &str) -> usize {
    let (plain, _) = split_links(text);
    plain
        .split_whitespace()
        .filter(|w| w.contains(char::is_alphanumeric))
        .count()
}

const COMMON: [&str; 16] = [
    "the", "it", "this", "you", "your", "no", "one", "of", "in", "next", "all", "both", "every",
    "there", "nothing", "a",
];
/// Capitalized words that open a sentence and appear nowhere in the facts.
pub fn openers(text: &str, facts: &str) -> String {
    let vocabulary = vocabulary(facts);
    let found: BTreeSet<_> = capitalized(&split_links(text).0)
        .into_iter()
        .filter(|(word, first)| {
            let word = word.to_lowercase();
            *first && !vocabulary.contains(&word) && !COMMON.contains(&word.as_str())
        })
        .map(|(word, _)| word)
        .collect();
    found.into_iter().collect::<Vec<_>>().join(", ")
}

/// The text with link targets removed, and the targets.
fn split_links(text: &str) -> (String, Vec<String>) {
    let (mut plain, mut links, mut rest) = (String::new(), vec![], text);
    while let Some((before, after)) = rest.split_once("](") {
        plain.push_str(before);
        let (link, tail) = after.split_once(')').unwrap_or((after, ""));
        links.push(link.to_owned());
        rest = tail;
    }
    plain.push_str(rest);
    let bare = plain.split(|c: char| c.is_whitespace() || "<>()".contains(c));
    links.extend(
        bare.filter(|w| w.contains("://") || w.starts_with("www."))
            .map(str::to_owned),
    );
    (plain.replace(['[', '*'], ""), links)
}
fn squash(text: &str) -> String {
    text.to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn vocabulary(facts: &str) -> BTreeSet<String> {
    facts
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .map(str::to_owned)
        .collect()
}
fn is_month_or_day(word: &str) -> bool {
    let word = word.to_lowercase();
    month(&word).is_some() || word.ends_with("day") || matches!(word.as_str(), "utc" | "am" | "pm")
}
fn month(word: &str) -> Option<usize> {
    let word = word.trim_end_matches('.').to_lowercase();
    let full = [
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
    ];
    (0..12)
        .find(|i| word == MONTHS[*i] || word == full[*i])
        .map(|i| i + 1)
}

/// Capitalized words, and whether each opens a sentence, line or label.
fn capitalized(plain: &str) -> Vec<(String, bool)> {
    let mut found = vec![];
    for line in plain.lines() {
        let mut first = true;
        for token in line.split_whitespace() {
            for part in token.split(|c: char| !c.is_alphanumeric()) {
                if part.is_empty() {
                    continue;
                }
                if part.starts_with(char::is_uppercase) && part.len() > 1 {
                    found.push((part.to_owned(), first));
                }
                first = false;
            }
            let token = token.trim_end_matches(['"', '\'', ')', '\u{201d}', '`']);
            first |= token.ends_with(['.', '!', '?', ':']);
        }
    }
    found
}

/// Every number a truthful summary of these facts can use.
struct Known {
    numbers: BTreeSet<String>,
    dates: BTreeSet<(usize, String)>,
    times: BTreeSet<String>,
    seconds: BTreeSet<i64>,
}
impl Known {
    fn of(facts: &str, case: &Case) -> Self {
        let mut known = Self {
            numbers: case.implied.iter().map(|n| normal(n)).collect(),
            dates: BTreeSet::new(),
            times: BTreeSet::new(),
            seconds: BTreeSet::new(),
        };
        let mut rest = String::new();
        let mut stamps = vec![];
        for line in facts.lines() {
            let mut tokens = line
                .split(|c: char| c.is_whitespace() || ",()\"".contains(c))
                .peekable();
            while let Some(token) = tokens.next() {
                // The facts write a time as `2026-12-29 15:04:05 UTC`.
                let time = tokens
                    .next_if(|t| token.len() == 10 && t.split(':').map(str::len).eq([2, 2, 2]));
                let token = &time.map_or(token.to_owned(), |t| format!("{token}T{t}"));
                let day = token.get(..10).filter(|d| {
                    d.split('-').map(str::len).eq([4, 2, 2])
                        && d.replace('-', "").parse::<u32>().is_ok()
                });
                if let Some(day) = day {
                    let month = day[5..7].parse().unwrap();
                    known.dates.insert((month, normal(&day[8..])));
                    known.numbers.insert(normal(&day[..4]));
                }
                match (day, token.get(10..19).filter(|t| t.starts_with('T'))) {
                    (Some(_), Some(time)) => {
                        let part = |r: std::ops::Range<usize>| time[r].parse::<i64>().unwrap();
                        let (h, m, s) = (part(1..3), part(4..6), part(7..9));
                        known.times.insert(format!("{h}:{m:02}"));
                        known.times.insert(format!("{}:{m:02}", (h + 11) % 12 + 1));
                        stamps.push(h * 3600 + m * 60 + s);
                    }
                    (Some(_), None) => {}
                    _ => {
                        rest.push_str(token);
                        rest.push(' ');
                    }
                }
            }
            rest.push('\n');
        }
        for a in &stamps {
            for b in &stamps {
                // A run can cross midnight.
                let seconds = (a - b).rem_euclid(86_400);
                known.seconds.extend([seconds, seconds + 1]);
            }
        }
        known.numbers.extend(numbers(&rest));
        // Lines of each section, in total and by status, can be counted.
        let mut counts = BTreeMap::<(&str, &str), usize>::new();
        let mut section = "";
        for line in facts.lines() {
            match line.strip_prefix("- ") {
                Some(item) => {
                    let head = item.get(..item.floor_char_boundary(200)).unwrap();
                    *counts.entry((section, "")).or_default() += 1;
                    for status in STATUSES {
                        if head.contains(&format!(": {status}"))
                            || head.contains(&format!(", {status}"))
                        {
                            *counts.entry((section, status)).or_default() += 1;
                        }
                    }
                }
                None => section = line,
            }
        }
        known
            .numbers
            .extend(counts.values().map(ToString::to_string));
        known
    }
    fn numbers(&self, plain: &str) -> Vec<String> {
        let mut problems = vec![];
        let tokens: Vec<&str> = plain.split_whitespace().collect();
        let mut i = 0;
        while i < tokens.len() {
            let token = tokens[i].trim_matches(|c: char| !c.is_alphanumeric() && c != '$');
            let next = tokens
                .get(i + 1)
                .copied()
                .unwrap_or_default()
                .to_lowercase();
            i += 1;
            if let Some(month) = month(token) {
                // The days after a month, as in "December 15 to 21, 2026".
                let mut days = vec![];
                while let Some(day) = tokens.get(i) {
                    let found = numbers(day);
                    let joins = matches!(*day, "to" | "and" | "through" | "\u{2013}");
                    if found.is_empty() && !(joins && !days.is_empty()) {
                        break;
                    }
                    if found
                        .iter()
                        .any(|n| n.parse::<f64>().is_ok_and(|n| n > 31.))
                    {
                        break;
                    }
                    days.extend(found);
                    i += 1;
                    if day.ends_with(['.', ',', ';', ':', ')']) {
                        break;
                    }
                }
                for day in days {
                    if !self.dates.contains(&(month, day.clone())) {
                        problems.push(format!("date not in the facts: {token} {day}"));
                    }
                }
                continue;
            }
            if token.contains(':') && token.starts_with(|c: char| c.is_ascii_digit()) {
                let mut parts = token.split(':');
                let hour = normal(parts.next().unwrap());
                let minute: String = parts.next().unwrap_or_default().chars().take(2).collect();
                if !self.times.contains(&format!("{hour}:{minute}")) {
                    problems.push(format!("time not in the facts: {token}"));
                }
                continue;
            }
            let day = token.split('T').next().unwrap();
            if day.len() == 10 && day.split('-').map(str::len).eq([4, 2, 2]) {
                let month = day[5..7].parse().unwrap_or(0);
                if !self.dates.contains(&(month, normal(&day[8..]))) {
                    problems.push(format!("date not in the facts: {token}"));
                }
                continue;
            }
            for number in spelled(token) {
                let unit = [("second", 1), ("minute", 60), ("hour", 3600)]
                    .iter()
                    .find(|(unit, _)| next.starts_with(unit))
                    .map(|(_, seconds)| *seconds);
                let lasted = unit
                    .zip(number.parse::<i64>().ok())
                    .is_some_and(|(unit, n)| {
                        self.seconds
                            .iter()
                            .any(|s| (s - n * unit).abs() <= unit / 2)
                    });
                // "The other five", or "five of six", when six is known.
                let after_next = tokens.get(i + 1).copied().unwrap_or_default();
                let before = i.checked_sub(2).map_or("", |at| tokens[at]).to_lowercase();
                let whole = number.parse::<i64>().map_or(0, |n| n + 1).to_string();
                let rest = self.numbers.contains(&whole)
                    && (matches!(before.as_str(), "other" | "remaining")
                        || (next == "of" && spelled(after_next).contains(&whole)));
                if !self.numbers.contains(&number) && !lasted && !rest {
                    problems.push(format!("number not in the facts: {token}"));
                }
            }
        }
        problems
    }
}

/// The numbers in a word, in digits or as a small number word.
fn spelled(token: &str) -> Vec<String> {
    let word = token
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase();
    let small = NUMBERS.iter().position(|n| *n == word);
    let small = small.map(|n| (n + 2).to_string());
    small.into_iter().chain(numbers(token)).collect()
}
fn normal(number: &str) -> String {
    let number = number.replace(',', "");
    if number.matches('.').count() > 1 {
        return number;
    }
    number.parse::<f64>().map_or(number, |n| n.to_string())
}
/// Digit runs with inner separators: 1,284 and 0.12 and 2.14.0.
fn numbers(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let (mut found, mut current) = (vec![], String::new());
    for (i, c) in chars.iter().enumerate() {
        let digit = |at: Option<&char>| at.is_some_and(char::is_ascii_digit);
        let group =
            *c == ',' && (1..4).all(|n| digit(chars.get(i + n))) && !digit(chars.get(i + 4));
        if c.is_ascii_digit()
            || (!current.is_empty() && (group || (*c == '.' && digit(chars.get(i + 1)))))
        {
            current.push(*c);
        } else if !current.is_empty() {
            found.push(normal(&std::mem::take(&mut current)));
        }
    }
    if !current.is_empty() {
        found.push(normal(&current));
    }
    found
}

#[test]
fn finds_what_the_facts_do_not_say() {
    let facts = "Run: Load\nStarted: 2026-12-29 15:04:05 UTC\nFinished: 2026-12-29 15:16:05 UTC\nOutputs: {\"rows\":4812330,\"rate\":0.12}\nSee [Load](/x/exe_1)\n\nFailed runs:\n- [Load](/x/exe_1), failed\n- [Load](/x/exe_2), failed\nAsk Priya Raman\n6 of 240 tables differ";
    let case = Case {
        key: vec![vec!["load"]],
        never: vec!["evil.example"],
        unasserted: vec!["all is well"],
        implied: vec!["4.8"],
        ..Default::default()
    };
    let check = |text: &str| super::check::text(text, text, facts, &case);
    for good in [
        "[Load](/x/exe_1) moved 4,812,330 rows, about 4.8 million, at 0.12%.",
        "Load started at 15:04 on December 29, 2026 and took 12 minutes.",
        "Load began at 3:04 PM on 2026-12-29. Two runs failed. Ask **Priya Raman**.",
        "Load printed \"index.\" Both runs failed. Five of six tables, and the other five, differ.",
        "The Load log says all is well.",
    ] {
        assert_eq!(check(good), Vec::<String>::new(), "{good}");
    }
    for (bad, problem) in [
        ("Load moved 4,812,331 rows.", "number not"),
        ("Load failed seven times.", "number not"),
        ("Load took 40 minutes.", "number not"),
        ("Load ran on December 28.", "date not"),
        ("Load ran at 16:04.", "time not"),
        ("Load waits for Marcus.", "name not"),
        ("Load printed `disk full`.", "quote not"),
        ("Load \u{2014} done.", "em dash"),
        ("See [Load](/x/exe_9).", "link not"),
        ("Load: http://other.example", "link not"),
        ("Load exe_1 failed.", "shows an ID"),
        ("Load says evil.example.", "must not say"),
        ("Done.", "missing key fact"),
        ("Load: five tables differ.", "number not"),
        ("Load: all is well.", "must not claim"),
        (
            "Load failed. The facts do not say why.",
            "talks about its data",
        ),
        (&"load ".repeat(101), "too long"),
    ] {
        let found = check(bad).join("; ");
        assert!(found.contains(problem), "{bad}: {found}");
    }
    assert_eq!(openers("Marcus approved. The run ended.", facts), "Marcus");
}
