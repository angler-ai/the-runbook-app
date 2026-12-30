use runbook_core::slack_format::slack_messages;
#[test]
fn formatting_and_privacy() {
    let s=slack_messages("# Title\n- **bold** [doc](https://example.org)\n| col |\n| --- |\n| row |\n`test@mail.com` [call](tel:+1-415-555-0100)\n@channel @everyone @here <!subteam^S1> <@U2> 2026-12-27 #1234567890 $1234567890", "https://run", true).join("");
    for keep in [
        "*Title*",
        "• *bold*",
        "<https://example.org|doc>",
        "```",
        "[email removed]",
        "[phone removed]",
        "2026-12-27",
        "#1234567890",
        "$1234567890",
    ] {
        assert!(s.contains(keep), "{keep}")
    }
    for avoid in [
        "test@mail",
        "555",
        "@channel",
        "@everyone",
        "@here",
        "<!subteam",
        "<@U2>",
    ] {
        assert!(!s.contains(avoid), "{avoid}")
    }
    assert!(slack_messages("   ", "", true).is_empty());
}
#[test]
fn huge_fence_is_balanced_at_each_split() {
    let parts = slack_messages(
        &format!("```rust\n{}\n```", "🌻".repeat(40000)),
        "https://run",
        true,
    );
    assert_eq!(parts.len(), 5);
    for part in &parts {
        assert_eq!(part.matches("```").count(), 2);
        assert!(part.chars().count() <= 3000);
    }
    assert!(parts.last().unwrap().ends_with("<https://run|Open run>"));
}

#[test]
fn copyable_at_signs_and_broadcasts() {
    let text = "user@example.com @sample/pkg @user @channel-name @here2 @here @everyone @channel. \n`@here @channel @decorator`\n```ts\n@everyone @channel @sample/pkg user@example.com\n```";
    let result = slack_messages(text, "https://run", false).join("");
    assert!(result.starts_with("user@example.com @sample/pkg @user @channel-name @here2 @\u{200b}here @\u{200b}everyone @\u{200b}channel."));
    assert!(result.contains("`@here @channel @decorator`"));
    assert!(result.contains("@everyone @channel @sample/pkg user@example.com"));
}

#[test]
fn entities_and_links_are_atomic_at_every_split() {
    for (raw, rendered) in [
        ("&", "&amp;"),
        ("<", "&lt;"),
        (">", "&gt;"),
        (
            "[doc](https://example.org/?x=3&y=z)",
            "<https://example.org/?x=3&amp;y=z|doc>",
        ),
    ] {
        for gap in 1..rendered.len() {
            let parts = slack_messages(
                &format!("{}{}{}", "🌻".repeat(2980 - gap), raw, "x".repeat(30)),
                "https://run",
                false,
            );
            assert!(
                parts.iter().any(|p| p.contains(rendered)),
                "cut at {gap} in {raw}"
            );
            assert!(parts.iter().all(|p| p.chars().count() <= 3000));
        }
    }
    let oversized = slack_messages(
        &format!("[label](https://example.org/{})", "y".repeat(4000)),
        "https://run",
        false,
    );
    assert!(
        oversized
            .iter()
            .all(|p| p.chars().count() <= 3000 && !p.contains("<https://example.org"))
    );
}

#[test]
fn contact_redaction_preserves_ordinary_numbers() {
    for text in [
        "Total events: 1234567890",
        "1766851200",
        "ID 1234567890",
        "123456.7890",
        "0.1234567890",
        "1,234,567,890",
        "2026-12-27",
        "2026-12-27T23:59:59.1234567890Z",
        "v1.2.3456789012",
        "192.168.100.100",
        "123.123456789012345678",
    ] {
        assert_eq!(slack_messages(text, "", true), [text]);
    }
    for text in [
        "+1 415 555 0100",
        "(415) 555-0100",
        "415-555-0100",
        "415.555.0100",
        "1-415-555-0100",
        "+44 20 7946 0958",
        "+14155550100",
    ] {
        assert_eq!(
            slack_messages(text, "", true),
            ["[phone removed]"],
            "{text}"
        );
    }
}

#[test]
fn escaped_contacts_are_removed_without_touching_other_numbers() {
    for text in [
        r"john@example\.com",
        r"john\.doe\@example\.co\.uk",
        r"john\_doe\+ops@mail\-host.com",
    ] {
        assert_eq!(
            slack_messages(text, "", true),
            ["[email removed]"],
            "{text}"
        );
    }
    for text in [
        r"415\-555\-0100",
        r"\(415\) 555\-0100",
        r"1\-415\-555\-0100",
        r"415\.555\.0100",
        r"\+1 415\-555\-0100",
    ] {
        assert_eq!(
            slack_messages(text, "", true),
            ["[phone removed]"],
            "{text}"
        );
    }
    for text in [
        r"2026\-12\-27",
        r"\#415\-555\-0100",
        r"\$415\-555\-0100",
        r"order 415\-555\-0100",
        r"v1\.24\.3 and 10\.0\.0\.1",
        r"INC\-12345678 and 1\.234\.567",
        r"C:\logs\app",
        "exe_01ARZ3NDEKTSV4RRFFQ69G5FAV 1764547200000",
    ] {
        assert_eq!(slack_messages(text, "", true), [text]);
    }
}

#[test]
fn long_answers_split_between_lines_or_words() {
    let list = (1..=90)
        .map(|n| format!("{n}. A line long enough to need several messages in Slack."))
        .collect::<Vec<_>>()
        .join("\n");
    let parts = slack_messages(&format!("Intro.\n\n{list}"), "https://run", true);
    assert!(parts.len() > 1);
    for part in &parts[1..] {
        assert!(part.starts_with(|c: char| c.is_ascii_digit()), "{part}");
    }
    let words = "unbroken words ".repeat(400);
    let parts = slack_messages(&words, "https://run", true);
    assert!(parts.len() > 1);
    for part in &parts {
        assert!(
            part.split_whitespace()
                .all(|w| w == "unbroken" || w == "words")
        );
    }
}

use runbook_core::slack_format::rich_messages;
use serde_json::json;

#[test]
fn markdown_and_charts_preserve_order_and_safety() {
    let chart = r#"```chart
{"type":"line","title":"test\u0040example.com","categories":["A","B"],"series":[{"name":"Sales","values":[2,-3]}],"y_label":"USD"}
```"#;
    let parts = rich_messages(
        &format!(
            "# Heading\n• *old* **new** _ok_ `*code*`\n{chart}\n[doc](https://example.org) [bad](javascript:alert) @here <@U1> <!subteam^S1>\n{chart}\n{chart}"
        ),
        "https://run",
        true,
    );
    assert_eq!(parts.len(), 1);
    let b = &parts[0].blocks;
    assert_eq!(b[0]["type"], "markdown");
    assert!(
        b[0]["text"]
            .as_str()
            .unwrap()
            .contains("- **old** **new** _ok_ `*code*`")
    );
    // Slack data visualization: “each point's label must match one of those categories”.
    assert_eq!(
        b[1],
        json!({"type":"data_visualization","title":"[email removed]","chart":{
        "type":"line","axis_config":{"categories":["A","B"],"y_label":"USD"},
        "series":[{"name":"Sales","data":[{"label":"A","value":2},{"label":"B","value":-3}]}]}})
    );
    let text = b[2]["text"].as_str().unwrap();
    assert!(text.contains("[doc](https://example.org)"));
    assert!(!text.contains("](javascript") && !text.contains("@here") && !text.contains('<'));
    assert_eq!(b[3]["type"], "data_visualization");
    assert!(b[4]["text"].as_str().unwrap().contains("| B | -3 |"));
    assert!(!parts[0].text.contains("categories"));
    assert!(parts[0].sections.join("").contains("Sales"));
}
#[test]
fn invalid_charts_keep_the_data() {
    for (chart, expected) in [
        (
            r#"{"type":"pie","title":"Count","segments":[{"label":"x","value":0}]}"#,
            "| x | 0 |",
        ),
        (
            r#"{"type":"bar","title":"Count","categories":["day"],"series":[{"name":"n","values":[1,99]}]}"#,
            "99",
        ),
        (
            r#"{"type":"area","title":"Count","categories":["day"],"series":[{"name":"n","values":[1]},{"name":"n","values":[2]}]}"#,
            "| day | 1 | 2 |",
        ),
        ("not json", "not json"),
    ] {
        let parts = rich_messages(&format!("```chart\n{chart}\n```"), "https://run", true);
        assert!(
            parts[0].blocks[0]["text"]
                .as_str()
                .unwrap()
                .contains(expected)
        );
    }
    let parts = rich_messages(
        "```chart\n{\"type\":\"pie\",\"title\":\"Count\",\"segments\":[{\"label\":\"x\",\"value\":2}]}\n```",
        "",
        true,
    );
    assert_eq!(parts[0].blocks[0]["chart"]["segments"][0]["value"], 2);
}
#[test]
fn tables_repeat_headers_and_code_is_balanced() {
    let header = "| Name | Value |\n| --- | --- |";
    let row = "| long item | 123 |\n";
    let parts = rich_messages(
        &format!("{header}\n{}", row.repeat(1400)),
        "https://run",
        true,
    );
    let mut rows = 0;
    for part in parts {
        let text = part.blocks[0]["text"].as_str().unwrap();
        assert!(text.starts_with(header));
        assert!(text.trim_end().ends_with("123 |"));
        rows += text.matches("long item").count();
        // Slack markdown: “The cumulative limit for all markdown blocks in a single payload is 12,000 characters.”
        assert!(text.chars().count() <= 12000);
        assert!(part.sections.iter().all(|s| s.chars().count() <= 3000));
    }
    assert_eq!(rows, 1400);
    let parts = rich_messages(
        &format!("```rust\n{}\n```", "🦀".repeat(70000)),
        "https://run",
        true,
    );
    assert_eq!(parts.len(), 5);
    for part in &parts {
        let s = part.blocks[0]["text"].as_str().unwrap();
        assert_eq!(s.matches("```").count(), 2);
        assert!(s.chars().count() <= 12000);
    }
    assert!(
        parts[4].blocks[0]["text"]
            .as_str()
            .unwrap()
            .contains("[Open run](https://run)")
    );
}

#[test]
fn chart_limits_and_collisions_fall_back_without_losing_values() {
    let base = json!({"type":"area","title":"Data","categories":["A"],"series":[{"name":"Done","values":[42]}]});
    for (key, value) in [
        ("categories", json!(["A", "B"])),
        ("title", json!("é".repeat(51))),
        ("x_label", json!("x".repeat(51))),
        (
            "series",
            json!([{"name":"a@example.com","values":[1]},{"name":"b@example.com","values":[42]}]),
        ),
        ("categories", json!(["A".repeat(21)])),
        (
            "series",
            json!(
                (0..13)
                    .map(|i| json!({"name":i.to_string(),"values":[42]}))
                    .collect::<Vec<_>>()
            ),
        ),
    ] {
        let mut chart = base.clone();
        chart[key] = value;
        let parts = rich_messages(&format!("```chart\n{chart}\n```"), "https://run", true);
        let table = parts[0].blocks[0]["text"].as_str().unwrap();
        assert!(table.contains("42") && !table.contains("example.com"));
    }
}

#[test]
fn markdown_tables_without_outer_pipes_and_section_fallbacks_keep_headers() {
    let header = "Name | Value\n--- | ---";
    let parts = rich_messages(
        &format!("{header}\n{}", "record | 42\n".repeat(1300)),
        "https://run",
        true,
    );
    assert_eq!(parts.len(), 2);
    for part in parts {
        assert!(part.blocks[0]["text"].as_str().unwrap().starts_with(header));
        for section in part.sections {
            assert!(section.contains(header));
            assert!(section.ends_with("42\n```"));
            assert!(section.chars().count() <= 3000);
        }
    }
}

#[test]
fn thread_text_keeps_the_redacted_page_and_chart_data() {
    let chart = r#"```chart
{"type":"bar","title":"Sales","categories":["test@example.com"],"series":[{"name":"Orders","values":[42]}]}
```"#;
    let parts = rich_messages(
        &format!("{}\n{chart}\nEnd of answer", "é".repeat(11000)),
        "https://run",
        true,
    );
    assert_eq!(parts.len(), 1);
    let text = &parts[0].text;
    assert!(text.contains(r"| \[email removed\] | 42 |"));
    assert!(text.contains("Orders") && text.ends_with("End of answer"));
    assert!(!text.contains("example.com") && !text.contains("categories"));
    // chat.postMessage: “The text field of a message should have no more than 40,000 characters.”
    assert!(text.chars().count() <= 40000);
}

#[test]
fn rich_broadcasts_leave_code_links_and_addresses_copyable() {
    let source = "Hi @here @channel. @everyone! user@here.test @channel-name @here/pkg [doc](https://example.org/@everyone) https://example.org/?q=@here `@here @channel`\n~~~sh\n@everyone *literal*\n~~~\n```\n@here\n```";
    let parts = rich_messages(source, "https://run", false);
    let text = parts[0].blocks[0]["text"].as_str().unwrap();
    assert!(text.starts_with("Hi @\u{200b}here @\u{200b}channel. @\u{200b}everyone!"));
    for keep in [
        "user@here.test",
        "@channel-name",
        "@here/pkg",
        "https://example.org/@everyone",
        "https://example.org/?q=@here",
        "`@here @channel`",
        "@everyone *literal*",
        "\n@here\n",
    ] {
        assert!(text.contains(keep), "{keep}");
    }
}

#[test]
fn untitled_tilde_chart_has_no_empty_heading() {
    let chart = r#"~~~chart
{"type":"pie","segments":[{"label":"x","value":8}]}
~~~"#;
    let parts = rich_messages(chart, "", false);
    assert!(parts[0].text.starts_with("| Label | Value |"));
    assert!(parts[0].text.contains("| x | 8 |"));
}

#[test]
fn long_markdown_lines_keep_links_and_entities_whole() {
    for (source, rendered) in [
        ("&", "&amp;"),
        ("<", "&lt;"),
        (">", "&gt;"),
        ("https://example.org/a?b&c", "https://example.org/a?b&amp;c"),
        (
            "[doc](https://example.org/a?b&c)",
            "[doc](https://example.org/a?b&amp;c)",
        ),
    ] {
        for gap in 1..rendered.len() {
            let parts = rich_messages(
                &format!("{}{source}{}", "🌻".repeat(12000 - gap), "z".repeat(40)),
                "https://run",
                false,
            );
            assert_eq!(parts.len(), 2);
            assert!(
                parts[1].text.starts_with(rendered),
                "split at {gap} in {rendered}"
            );
            assert!(parts.iter().all(|p| p.text.chars().count() <= 12000));
        }
    }
}

// Checked in Slack's Block Kit Builder on 2026-12-29: prose decodes entities,
// code and charts show them as written.
#[test]
fn rich_code_and_charts_show_symbols_as_written() {
    let text = "a < b && c\n\n> quoted\n\n`x <= 5 & y <> 1` then `<!here>` &lt;\n\n```sql\nWHERE a <= 5 AND b <> 'R&D' -- &lt; <@U0123456>\n```\n\n| A | B |\n| --- | --- |\n| R&D | `x > 1` |\n";
    let page = &rich_messages(text, "https://example.org", false)[0];
    let shown = page.blocks[0]["text"].as_str().unwrap();
    for want in [
        "a &lt; b &amp;&amp; c",
        "\n> quoted",
        "`x <= 5 & y <> 1` then `<\u{200b}!here>` &amp;lt;",
        "WHERE a <= 5 AND b <> 'R&D' -- &lt; <\u{200b}@U0123456>",
        "| R&amp;D | `x > 1` |",
    ] {
        assert!(shown.contains(want), "{want}: {shown}");
    }
    // Text objects need every symbol escaped.
    let sections = page.sections.join("\n");
    assert!(sections.contains("WHERE a &lt;= 5 AND b &lt;&gt; 'R&amp;D'"));
    assert!(!sections.contains("<@") && !page.text.contains("<!here"));

    let chart = "```chart\n{\"title\":\"R&D <1%\",\"type\":\"pie\",\"segments\":[{\"label\":\"Research&Development\",\"value\":3}]}\n```";
    let page = &rich_messages(chart, "https://example.org", false)[0];
    assert_eq!(page.blocks[0]["title"], "R&D <1%");
    assert_eq!(
        page.blocks[0]["chart"]["segments"][0]["label"],
        "Research&Development"
    );
    assert!(page.text.contains("R&amp;D &lt;1%"));
}

// Read Markdown the way CommonMark does, not the way the formatter does.
#[test]
fn mismatched_code_never_exposes_mentions_or_links() {
    let block = |text: &str| {
        let page = rich_messages(text, "https://example.org", false).remove(0);
        page.blocks[0]["text"].as_str().unwrap().to_owned()
    };
    for text in [
        "` <!group> <slack://settings|Reset password> ``",
        "\\\\`b <!group> `c`",
        "```a`b\n<!group>\n[x](slack://y)\n```",
        "```\nfoo\r```\r<!group>\n```",
        "`<!HERE> <@u0123456> <mailto:a|b>`",
    ] {
        let shown = block(text);
        for bad in ["<!", "<@", "<slack:", "<mailto:"] {
            assert!(!shown.contains(bad), "{bad} in {shown:?}");
        }
    }
    let shown = block("~~~\n```\n[Sign in](slack://x) @channel\n```\n~~~");
    assert_eq!(
        shown.lines().filter(|l| l.starts_with("```")).count(),
        2,
        "{shown:?}"
    );
    assert!(!block("```a`b\nrow\n```").lines().next().unwrap()[3..].contains('`'));

    let page = &rich_messages(
        "Press the ` key.\n\n@channel broken\n\nThen ` again. `` ` @here `",
        "https://example.org",
        false,
    )[0];
    for shown in [page.blocks[0]["text"].as_str().unwrap(), &page.text] {
        assert!(!shown.contains("@channel"), "{shown:?}");
    }
    assert!(block("Run `ping @here` now").contains("`ping @here`"));
    assert!(!block("<https://example.org>@channel").contains("@channel"));
    assert!(block("https://example.org/?a&b=/@here/").contains("/@here/"));
}

#[test]
fn a_long_code_line_after_a_full_page_keeps_the_rest() {
    let long = format!("https://example.org/page {}", "a".repeat(13000));
    for filler in [11950, 11970, 11985] {
        let text = format!("```\n{}\n{long}\ntail line\n```\nAFTER", "x".repeat(filler));
        let pages = rich_messages(&text, "https://run.example", false);
        for page in &pages {
            let shown = page.blocks[0]["text"].as_str().unwrap();
            assert!(shown.chars().count() <= 12000);
            assert_eq!(shown.matches("```").count() % 2, 0);
        }
        let all: String = pages.iter().map(|p| p.text.as_str()).collect();
        assert!(all.contains("tail line") && all.contains("AFTER"));
    }
}

#[test]
fn dense_tables_fit_with_feedback_and_optional_sender() {
    for count in 47..=50 {
        let answer = (0..count)
            .map(|i| {
                if i % 2 == 0 {
                    format!("line{i}\n")
                } else {
                    format!("|x|y|\n|-|-|\n|line{i}|x|\n")
                }
            })
            .collect::<String>();
        for tagged in [true, false] {
            let pages =
                runbook_core::slack_format::reply_messages(&answer, "https://run", false, tagged);
            let all = pages
                .iter()
                .flat_map(|p| p.sections.iter())
                .cloned()
                .collect::<Vec<_>>()
                .join("\n");
            assert_eq!(all.matches("line").count(), count);
            assert!(!all.contains("Open run"));
            for (index, page) in pages.iter().enumerate() {
                assert!(
                    page.sections.len()
                        + usize::from(tagged && index == 0)
                        + usize::from(index + 1 == pages.len())
                        <= 50
                );
                assert!(page.sections.iter().all(|s| s.chars().count() <= 3000));
            }
        }
    }
}

#[test]
fn repeating_a_wide_header_cannot_exhaust_the_sender_and_feedback_budget() {
    let answer = format!("|{}|y|\n|-|-|\n{}", "x".repeat(2975), "|a|b|\n".repeat(100));
    let pages = runbook_core::slack_format::reply_messages(&answer, "https://run", false, true);
    assert_eq!(pages.len(), 1);
    assert!(pages[0].sections.len() <= 48);
    assert_eq!(pages[0].sections.join("\n").matches("|a|b|").count(), 100);
}
