use runbook_spec::{compile, parse, restore};
const SOURCE: &str = r#"metadata: {id: agent}
spec:
  inputs:
    question: {type: string}
    conversation: {type: string}
  triggers:
    slack:
      - id: ask
        app: sample-ai-agent
        on: [direct_message, mention]
        channels: any
        reply: "${{ outputs.answer }}"
        inputs:
          question: "${{ message.text }}"
          conversation: "${{ message.conversation }}"
  steps:
    - {id: check, title: Check}
  outputs:
    answer: "${{ inputs.question }}"
"#;
#[test]
fn compiles_and_restores() {
    let c = compile(&parse(SOURCE).unwrap(), &Default::default()).unwrap();
    assert_eq!(
        restore(c.snapshot_bytes()).unwrap().ir().triggers,
        c.ir().triggers
    );
    let other = compile(
        &parse(&SOURCE.replace("channels: any", "channels: [C1]")).unwrap(),
        &Default::default(),
    )
    .unwrap();
    assert_ne!(c.hash(), other.hash());
}
#[test]
fn located_errors() {
    for (from, to, path) in [
        (
            "[direct_message, mention]",
            "[direct_message]\n        follow_ups: true",
            "0/follow_ups",
        ),
        ("outputs.answer", "outputs.unknown", "0/reply"),
        ("message.text", "message.email", "0/inputs/question"),
        ("  steps:", "      - id: ask\n  steps:", "1/id"),
        (
            "  steps:",
            "      - {id: other, app: sample-ai-agent, on: [mention], reply: ok}\n  steps:",
            "1/on",
        ),
        ("outputs.answer", "inputs.question", "0/reply"),
    ] {
        let err = compile(
            &parse(&SOURCE.replace(from, to)).unwrap(),
            &Default::default(),
        )
        .unwrap_err();
        assert_eq!(err.len(), 1, "{err:?}");
        assert_eq!(err[0].path, format!("/spec/triggers/slack/{path}"));
        assert!(err[0].line > 0);
    }
}
