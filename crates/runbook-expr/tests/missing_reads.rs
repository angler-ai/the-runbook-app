//! Missing values in short-circuited operands and the `??`
//! default operator.
use runbook_expr::*;
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn origin(path: &str) -> Origin {
    Origin {
        path: path.into(),
        record: RecordIdentity {
            execution_id: "e".into(),
            step_run_id: None,
            iteration_path: vec![],
            revision: 1,
        },
    }
}
fn node(path: &str, value: InputValue) -> InputNode {
    InputNode {
        origin: origin(path),
        value,
    }
}
fn decl(ty: u32, required: bool, nullable: bool) -> FieldDecl {
    FieldDecl {
        ty: TypeId(ty),
        nullable,
        required,
    }
}

/// `skipped` is a record whose optional `x` and `n` are absent, as a skipped
/// step's outputs are; `ran.x` is present; `maybe` is an explicit null.
fn fixture() -> (TypeEnv, Bindings) {
    let types = vec![
        TypeDef::String,
        TypeDef::Int,
        TypeDef::Record(BTreeMap::from([
            ("x".into(), decl(0, false, false)),
            ("n".into(), decl(1, false, false)),
        ])),
        TypeDef::List(TypeId(1)),
    ];
    let env = TypeEnv::new(&SchemaDef {
        types,
        roots: BTreeMap::from([
            ("skipped".into(), decl(2, true, false)),
            ("ran".into(), decl(2, true, false)),
            ("maybe".into(), decl(0, true, true)),
            ("absent".into(), decl(1, false, false)),
            ("nums".into(), decl(3, true, false)),
        ]),
    })
    .unwrap();
    let values = BTreeMap::from([
        (
            "skipped".into(),
            node("skipped", InputValue::Record(BTreeMap::new())),
        ),
        (
            "ran".into(),
            node(
                "ran",
                InputValue::Record(BTreeMap::from([
                    (
                        "x".into(),
                        node("ran.x", InputValue::String("hello".into())),
                    ),
                    ("n".into(), node("ran.n", InputValue::Int(3))),
                ])),
            ),
        ),
        ("maybe".into(), node("maybe", InputValue::Null)),
        (
            "nums".into(),
            node(
                "nums",
                InputValue::List(vec![node("nums[0]", InputValue::Int(1))]),
            ),
        ),
    ]);
    let bindings = Bindings::new(
        &env,
        &values,
        &origin(""),
        EventTime {
            unix_seconds: 0,
            nanos: 0,
        },
    )
    .unwrap();
    (env, bindings)
}

fn eval(source: &str) -> Result<Value, EvalError> {
    let (env, bindings) = fixture();
    let expr = check_expression(source, &env).unwrap_or_else(|e| panic!("{source}: {e:?}"));
    evaluate(&expr, &bindings, 100_000).map(|v| v.value)
}

fn missing(path: &str) -> Result<Value, EvalError> {
    Err(EvalError::MissingValue { path: path.into() })
}

#[test]
fn short_circuited_missing_reads_do_not_depend_on_operand_order() {
    for (source, expected) in [
        ("false && skipped.x == 'a'", Ok(json!(false))),
        ("skipped.x == 'a' && false", Ok(json!(false))),
        ("true || skipped.x == 'a'", Ok(json!(true))),
        ("skipped.x == 'a' || true", Ok(json!(true))),
        ("absent == 1 && false", Ok(json!(false))),
        ("absent == 1 || true", Ok(json!(true))),
        // The missing value decides the result: still a fault.
        ("skipped.x == 'a' && true", missing("skipped.x")),
        ("true && skipped.x == 'a'", missing("skipped.x")),
        ("skipped.x == 'a' || false", missing("skipped.x")),
        ("absent == 1", missing("absent")),
        ("skipped.x", missing("skipped.x")),
    ] {
        assert_eq!(eval(source), expected, "{source}");
    }
}

#[test]
fn absorbed_missing_reads_are_still_recorded() {
    let (env, bindings) = fixture();
    let expr = check_expression("skipped.x == 'a' && false", &env).unwrap();
    let evaluated = evaluate(&expr, &bindings, 100_000).unwrap();
    assert_eq!(evaluated.value, json!(false));
    assert_eq!(
        evaluated.stats.reads,
        vec![ReadRef {
            origin: origin("skipped.x"),
            kind: ReadKind::Absence,
        }]
    );
}

#[test]
fn coalesce_defaults_missing_and_null_values() {
    for (source, expected) in [
        ("skipped.x ?? ''", Ok(json!(""))),
        ("ran.x ?? ''", Ok(json!("hello"))),
        ("maybe ?? 'default'", Ok(json!("default"))),
        ("absent ?? 0", Ok(json!(0))),
        ("skipped.n ?? ran.n", Ok(json!(3))),
        ("skipped.x ?? maybe ?? 'last'", Ok(json!("last"))),
        ("maybe ?? null", Ok(json!(null))),
        ("nums[5] ?? 7", Ok(json!(7))),
        ("nums[0] ?? 7", Ok(json!(1))),
        ("(skipped.x ?? '') == ''", Ok(json!(true))),
        ("true ? skipped.x ?? 'a' : 'b'", Ok(json!("a"))),
        ("(skipped.x ?? 'a') == 'a' && ran.n == 3", Ok(json!(true))),
        // A default that is itself missing is still a fault.
        ("skipped.x ?? skipped.x", missing("skipped.x")),
    ] {
        assert_eq!(eval(source), expected, "{source}");
    }
}

#[test]
fn coalesce_is_typed_and_drops_nullability_only_with_a_present_default() {
    let (env, _) = fixture();
    for (source, expected) in [
        ("skipped.x ?? ''", ResultType::String),
        ("maybe ?? 'd'", ResultType::String),
        ("absent ?? 0", ResultType::Int),
        (
            "maybe ?? maybe",
            ResultType::Nullable(Box::new(ResultType::String)),
        ),
    ] {
        assert_eq!(
            check_expression(source, &env).unwrap().result_type(),
            expected,
            "{source}"
        );
    }
    assert!(matches!(
        check_expression("maybe ?? null", &env)
            .unwrap()
            .result_type(),
        ResultType::Null | ResultType::Nullable(_)
    ));
    // `??` binds looser than `==`: this compares '' with '' first.
    assert!(check_expression("skipped.x ?? '' == ''", &env).is_err());
    // Mixed types are refused as a conditional's mixed branches are.
    assert_eq!(
        check_expression("skipped.x ?? 1", &env).unwrap_err().code,
        check_expression("true ? skipped.x : 1", &env)
            .unwrap_err()
            .code,
    );
    assert_eq!(
        check_expression("skipped.x ??", &env).unwrap_err().code,
        "expression.syntax_error"
    );
}

#[test]
fn coalesce_records_the_reads_it_made() {
    let (env, bindings) = fixture();
    let read = |path: &str, kind| ReadRef {
        origin: origin(path),
        kind,
    };
    for (source, reads) in [
        ("ran.x ?? 'd'", vec![read("ran.x", ReadKind::Value)]),
        (
            "skipped.x ?? 'd'",
            vec![read("skipped.x", ReadKind::Absence)],
        ),
        (
            "skipped.x ?? ran.x",
            vec![
                read("skipped.x", ReadKind::Absence),
                read("ran.x", ReadKind::Value),
            ],
        ),
    ] {
        let expr = check_expression(source, &env).unwrap();
        assert_eq!(
            evaluate(&expr, &bindings, 100_000).unwrap().stats.reads,
            reads,
            "{source}"
        );
    }
}

#[test]
fn coalesce_works_in_templates_and_possible_strings() {
    let (env, bindings) = fixture();
    let template = check_template("reply: ${{ skipped.x ?? 'none' }}", &env).unwrap();
    let mut session = EvalSession::new(100_000).unwrap();
    assert_eq!(
        render_template(&template, &bindings, &mut session)
            .unwrap()
            .value,
        json!("reply: none")
    );
    let expr = check_expression("skipped.x ?? 'fallback'", &env).unwrap();
    let options = ["a".to_string(), "b".to_string()];
    let strings = expr
        .possible_strings(|root, field| (root == "skipped" && field == "x").then_some(&options[..]))
        .unwrap();
    assert_eq!(
        strings.into_iter().collect::<Vec<_>>(),
        ["a", "b", "fallback"]
    );
}
