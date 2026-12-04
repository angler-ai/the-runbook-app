#![cfg(unix)]

use runbook_model::function::{RuntimeFamily, RuntimeProfile::*};
use runbook_spec::functions::{
    LocalSyntaxValidator, SyntaxError, SyntaxValidator, validate_library,
};
use std::{env, time::Instant};

const PYTHON: &str =
    "\"\"\"runbook-function:v1\ninputs: {}\noutputs: {}\nconnections: []\n\"\"\"\n";
const TYPESCRIPT: &str = "/* runbook-function:v1\ninputs: {}\noutputs: {}\nconnections: []\n*/\n";

/// Run with the absolute interpreter paths in the local test environment.
#[test]
fn real_syntax_validation_and_latency() {
    let mut paths = std::collections::BTreeMap::new();
    for (profile, variable) in [
        (Python312, "RUNBOOK_FUNCTION_PYTHON312"),
        (Python313, "RUNBOOK_FUNCTION_PYTHON313"),
        (Node26, "RUNBOOK_FUNCTION_NODE26"),
    ] {
        let Some(path) = env::var_os(variable).filter(|path| !path.is_empty()) else {
            eprintln!(
                "Skipping real syntax validation: set {variable} to the trusted {} executable",
                profile.as_str()
            );
            return;
        };
        paths.insert(profile, path.into());
    }
    let validator = LocalSyntaxValidator::new(paths);
    let python =
        format!("{PYTHON}type Alias[T = int] = list[T]\nraise RuntimeError('never executed')\n");
    let (_, profiles) = validate_library(RuntimeFamily::Python, &python, &validator).unwrap();
    assert_eq!(profiles, [Python313].into());
    let misplaced = format!("value = 1\n{PYTHON}");
    assert_eq!(
        validate_library(RuntimeFamily::Python, &misplaced, &validator).unwrap_err()[0].code,
        "spec.function_contract_header"
    );
    let not_literal = PYTHON
        .replace("{}", "{{}}")
        .replacen("\"\"\"", "f\"\"\"", 1);
    assert_eq!(
        validate_library(RuntimeFamily::Python, &not_literal, &validator).unwrap_err()[0].code,
        "spec.function_contract_header"
    );
    assert!(matches!(
        validator.check(Python312, None, "return 1", false),
        Err(SyntaxError::Invalid { line: 1, .. })
    ));
    let typescript = format!(
        "{TYPESCRIPT}import {{ never }} from 'missing-package';\nconst x: number = 1;\nthrow Error('never executed');\n"
    );
    let (_, profiles) = validate_library(RuntimeFamily::Node, &typescript, &validator).unwrap();
    assert_eq!(profiles, [Node26].into());
    for source in [
        "\n  enum E { A }",
        "\n  namespace N { export const x = 1; }",
    ] {
        assert!(matches!(
            validator.check(Node26, None, source, false),
            Err(SyntaxError::UnsupportedTypeScript {
                line: 2,
                column: 3,
                ..
            })
        ));
    }
    assert!(matches!(
        validator.check(Node26, None, "let x: number;\nlet x: string;", false),
        Err(SyntaxError::Invalid { line: 2, .. })
    ));
    for (profile, source) in [
        (Python312, PYTHON),
        (Python313, &python),
        (Node26, &typescript),
    ] {
        let mut elapsed = (0..30)
            .map(|_| {
                let start = Instant::now();
                validator.check(profile, None, source, false).unwrap();
                start.elapsed().as_secs_f64() * 1000.0
            })
            .collect::<Vec<_>>();
        elapsed.sort_by(f64::total_cmp);
        eprintln!(
            "{} (n=30) p50 {:.1} ms, p95 {:.1} ms",
            profile.as_str(),
            elapsed[14],
            elapsed[28]
        );
    }
}
