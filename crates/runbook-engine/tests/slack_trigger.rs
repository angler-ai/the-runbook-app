use runbook_engine::{SlackMessage, slack_reply, slack_start, slack_working};
use runbook_model::Data;
use serde_json::json;
#[test]
fn isolated_slack_expressions() {
    let s = runbook_spec::parse(
        r#"metadata: {id: agent}
spec:
  inputs: {question: {type: string}}
  triggers:
    slack:
      - id: ask
        app: help
        on: [mention]
        follow_ups: true
        inputs: {question: "${{ message.text }}"}
        working: "${{ steps.triage.outputs.action == 'deep' }}"
        reply: "${{ outputs.answer }}"
  steps:
    - id: triage
      title: Check
      outputs: {action: {type: string}}
  outputs: {answer: ok}
"#,
    )
    .unwrap();
    let compiled = runbook_spec::compile(&s, &Default::default()).unwrap();
    let restored = runbook_spec::restore(compiled.snapshot_bytes()).unwrap();
    let t = &restored.ir().triggers.slack[0];
    assert_eq!(slack_reply(t, &Data::new()).unwrap(), None);
    let message = SlackMessage {
        text: "private".into(),
        ..Default::default()
    };
    assert_eq!(slack_start(t, &message, 12).unwrap()["question"], "private");
    for answer in ["", "  ", "hello"] {
        let data = Data::from([("answer".into(), json!(answer))]);
        assert_eq!(
            slack_reply(t, &data).unwrap(),
            (!answer.trim().is_empty()).then(|| answer.to_string())
        );
    }
    assert!(!slack_working(t, &Data::new()).unwrap());
    for (v, want) in [
        (json!({}), false),
        (json!({"outputs":{"action":"deep"}}), true),
    ] {
        assert_eq!(
            slack_working(t, &Data::from([("triage".into(), v)])).unwrap(),
            want
        );
    }
}
