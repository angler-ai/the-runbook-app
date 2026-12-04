use super::*;

#[cfg(unix)]
mod local;
#[cfg(unix)]
pub use local::LocalSyntaxValidator;

/// A Python module docstring extracted as a literal from its AST.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct PythonDocstring {
    pub text: String,
    /// One-based source line of the literal.
    pub line: usize,
}

/// Metadata returned after successful compile-only validation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct SyntaxCheck {
    pub docstring: Option<PythonDocstring>,
}

/// Source errors and validator availability errors are distinct. The latter
/// should be rendered as a recoverable operator problem.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyntaxError {
    Invalid {
        message: String,
        line: usize,
        column: usize,
    },
    UnsupportedTypeScript {
        message: String,
        line: usize,
        column: usize,
    },
    Unavailable {
        message: String,
    },
}

impl SyntaxError {
    /// Positions are relative to the script, including for inline YAML scalars.
    pub fn diagnostic(&self, path: &str) -> Diagnostic {
        match self {
            Self::Invalid {
                message,
                line,
                column,
            } => Diagnostic {
                line: *line,
                column: *column,
                ..error("spec.function_syntax", path, message)
            },
            Self::UnsupportedTypeScript {
                message,
                line,
                column,
            } => Diagnostic {
                line: *line,
                column: *column,
                ..error("spec.function_typescript_strip_only", path, message)
            },
            Self::Unavailable { message } => {
                error("spec.function_validator_unavailable", path, message)
            }
        }
    }
}

/// Trusted compile-only validation. Implementations must bound time, source,
/// memory and output, and must never import or execute author source.
///
/// Core calls this on a blocking executor with bounded concurrency. Library
/// uploads pass no exact release and try every configured syntax profile.
/// Reviewed compilation supplies the exact release from the Environment pin.
pub trait SyntaxValidator: Send + Sync {
    fn check(
        &self,
        profile: RuntimeProfile,
        exact_release: Option<&str>,
        source: &str,
        extract_python_docstring: bool,
    ) -> Result<SyntaxCheck, SyntaxError>;
}

/// Validate a library upload independently of runner availability. The accepted
/// profile set is persisted with the parsed contract. Failed profiles are
/// returned when none pass. The caller obtains the digest via `source_digest`.
pub fn validate_library(
    family: RuntimeFamily,
    source: &str,
    validator: &dyn SyntaxValidator,
) -> Result<(FunctionContract, BTreeSet<RuntimeProfile>), Vec<Diagnostic>> {
    source_size(source).map_err(|e| vec![e])?;
    let mut contract = match family {
        RuntimeFamily::Python => None,
        RuntimeFamily::Node => Some(parse_typescript_contract(source).map_err(|e| vec![e])?),
    };
    let mut profiles = BTreeSet::new();
    let mut errors = Vec::new();
    for &profile in RuntimeProfile::for_family(family) {
        match validator.check(profile, None, source, family == RuntimeFamily::Python) {
            Ok(result) => {
                if family == RuntimeFamily::Python {
                    let parsed = python_contract(result).map_err(|e| vec![e])?;
                    if contract
                        .as_ref()
                        .is_some_and(|previous| previous != &parsed)
                    {
                        return Err(vec![error(
                            "spec.function_contract_mismatch",
                            "",
                            "The Python profiles disagree on the module docstring.",
                        )]);
                    }
                    contract = Some(parsed);
                }
                profiles.insert(profile);
            }
            Err(error) => {
                let mut diagnostic = error.diagnostic("");
                diagnostic.message = diagnostic
                    .message
                    .map(|message| format!("{}: {message}", profile.as_str()));
                errors.push(diagnostic);
            }
        }
    }
    if let Some(contract) = contract.filter(|_| !profiles.is_empty()) {
        Ok((contract, profiles))
    } else {
        Err(errors)
    }
}
