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
