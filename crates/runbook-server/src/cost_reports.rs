//! Only aggregate dollars and calendar dates leave the installation.
use runbook_core::slack::{SlackApp, SlackTransport};
use runbook_store_postgres::{
    DatabaseConfig,
    cost_reports::{Delivery, claim, record},
};

fn classify(error: &str) -> Delivery<'_> {
    let code = error.strip_prefix("slack_").unwrap_or("");
    match code {
        "" | "unreachable" | "join" | "invalid_reply" => Delivery::Unknown,
        code if code
            .parse::<u16>()
            .is_ok_and(|status| !(400..500).contains(&status) || status == 408) =>
        {
            Delivery::Unknown
        }
        code if code.len() <= 80
            && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') =>
        {
            Delivery::Refused(code)
        }
        _ => Delivery::Unknown,
    }
}

pub(crate) async fn poll(database: &DatabaseConfig, app: Option<&SlackApp>, origin: &str) {
    let Some(app) = app else { return };
    let Ok(messages) = claim(database, None).await else {
        crate::log::warning("analytics", "Cost report query failed");
        return;
    };
    for message in messages {
        let params = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("tab", "analytics")
            .append_pair("view", "costs")
            .append_pair("from", &message.from)
            .append_pair("to", &message.to)
            .append_pair("tz", &message.zone)
            .finish();
        let text = format!(
            "{} <{origin}/settings/organization?{params}|Analytics>",
            message.text
        );
        let body = serde_json::json!({"channel":message.channel,"text":text,"unfurl_links":false,"unfurl_media":false});
        let response = crate::slack_http::SlackHttp
            .slack_api(&app.bot_token, "chat.postMessage", &[], Some(&body))
            .await;
        let outcome = match &response {
            Ok(_) => Delivery::Sent,
            Err(error) => classify(error),
        };
        if record(database, &message, outcome, None).await.is_err() {
            crate::log::warning("analytics", "Could not record Slack cost report outcome");
        }
    }
}
#[test]
fn retry_only_definite_refusals() {
    for code in [
        "slack_not_in_channel",
        "slack_channel_not_found",
        "slack_429",
    ] {
        assert!(matches!(classify(code), Delivery::Refused(_)))
    }
    for code in [
        "slack_unreachable",
        "slack_503",
        "slack_join",
        "slack_invalid_reply",
    ] {
        assert!(matches!(classify(code), Delivery::Unknown))
    }
}
