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

#[test]
fn sender_mentions_are_opt_in_and_survive_restore() {
    let compile_source = |s: &str| compile(&parse(s).unwrap(), &Default::default());
    use sha2::{Digest, Sha256};
    let old = compile_source(SOURCE).unwrap();
    // Compiled from SOURCE by release/0.8.0. A mixed deployment must
    // restore ordinary publications with the original snapshot reader.
    assert_eq!(
        format!("{:x}", Sha256::digest(old.snapshot_bytes())),
        "77b1c3fd3c2d11855518e7ad4515974e1a761f0879f214cb9769db83e1241132"
    );
    let with = |value: &str| {
        SOURCE.replace(
            "channels: any",
            &format!("channels: any\n        mention_sender: {value}"),
        )
    };
    let enabled = compile_source(&with("true")).unwrap();
    assert_ne!(enabled.hash(), old.hash());
    assert_eq!(compile_source(&with("false")).unwrap().hash(), old.hash());
    assert_eq!(
        restore(enabled.snapshot_bytes())
            .unwrap()
            .ir()
            .triggers
            .slack[0]
            .source()["mention_sender"],
        true
    );
    assert!(compile_source(&with("1")).is_err());
}
