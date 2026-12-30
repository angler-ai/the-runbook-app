//! Language and compilation contracts for PostgreSQL function steps.
use crate::{DataSchema, Diagnostic, SourceSpan};
use runbook_model::function::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

mod resolution;
mod validation;
pub use resolution::{FunctionCompileOptions, FunctionLibraryEntry, resolve_function_reference};
pub(crate) use resolution::{resolve, valid_stored_step};
#[cfg(unix)]
pub use validation::LocalSyntaxValidator;
pub use validation::{
    PythonDocstring, SyntaxCheck, SyntaxError, SyntaxValidator, validate_library,
};

/// Authored selector. A family-only selector uses the configured default.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RuntimeSelector {
    Profile(RuntimeProfile),
    Family(RuntimeFamily),
}

impl RuntimeSelector {
    pub fn parse(selector: &str) -> Option<Self> {
        match selector {
            "python" => Some(Self::Family(RuntimeFamily::Python)),
            "node" => Some(Self::Family(RuntimeFamily::Node)),
            _ => [RuntimeFamily::Python, RuntimeFamily::Node]
                .into_iter()
                .flat_map(RuntimeProfile::for_family)
                .find(|profile| profile.as_str() == selector)
                .copied()
                .map(Self::Profile),
        }
    }

    pub const fn family(self) -> RuntimeFamily {
        match self {
            Self::Profile(profile) => profile.family(),
            Self::Family(family) => family,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Profile(profile) => profile.as_str(),
            Self::Family(RuntimeFamily::Python) => "python",
            Self::Family(RuntimeFamily::Node) => "node",
        }
    }

    pub fn select(self, defaults: RuntimeDefaults) -> Option<RuntimeProfile> {
        let profile = match self {
            Self::Profile(profile) => profile,
            Self::Family(RuntimeFamily::Python) => defaults.python,
            Self::Family(RuntimeFamily::Node) => defaults.node,
        };
        (profile.family() == self.family()).then_some(profile)
    }
}

/// Per-family defaults supplied by operator configuration, independent of runners.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RuntimeDefaults {
    pub python: RuntimeProfile,
    pub node: RuntimeProfile,
}
impl Default for RuntimeDefaults {
    fn default() -> Self {
        Self {
            python: RuntimeProfile::Python312,
            node: RuntimeProfile::Node26,
        }
    }
}

/// Typed function source, with exact bytes for inline code and an alias for libraries.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum FunctionSource {
    Inline {
        script: String,
        digest: String,
    },
    Library {
        alias: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<FunctionVersionPin>,
    },
}

/// The tagged native function target within an otherwise ordinary task node.
/// Effective outputs are on the containing task. Consumers must dispatch on
/// this target before using any of the legacy actor or agent fields.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FunctionStep {
    pub source: FunctionSource,
    pub runtime: RuntimeSelector,
    pub environment: Option<String>,
    /// Before resolution, a library step may omit the declaration assertion.
    /// After resolution this is the effective closed input schema.
    pub inputs: Option<DataSchema>,
    /// Authored connection names consumed by the SDK. Omission means no network.
    pub connections: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<FunctionExecutionPin>,
    /// Non-secret reviewed rules kept with the immutable execution pins for later diffs.
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        serialize_with = "crate::schema::storage::serialize_map",
        deserialize_with = "crate::schema::storage::deserialize_map"
    )]
    pub binding_rules: BTreeMap<String, serde_json::Value>,
}

/// The language-neutral contract carried by an immutable library version.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FunctionContract {
    pub inputs: DataSchema,
    pub outputs: DataSchema,
    pub connections: Vec<String>,
}

/// A normalized project-relative path, which Git sync can write in a project
/// folder. A leading `./` is accepted in source, and removed here.
pub fn project_path(reference: &str) -> Option<&str> {
    let path = reference.strip_prefix("./").unwrap_or(reference);
    let valid = path.len() <= 4096
        && !path.contains(['\\', ':', '?', '#', '%'])
        && !path.chars().any(char::is_control)
        && !path
            .split('/')
            .any(|segment| matches!(segment, "" | "." | ".."));
    valid.then_some(path)
}

/// Validate a normalized, project-relative library reference. A leading `./`
/// is accepted in source, and removed when comparing provenance.
pub fn function_path(reference: &str) -> Option<(&str, &str, RuntimeFamily)> {
    let path = project_path(reference)?;
    let (name, extension) = path.rsplit('/').next()?.rsplit_once('.')?;
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let family = match extension {
        "py" => RuntimeFamily::Python,
        "ts" => RuntimeFamily::Node,
        _ => return None,
    };
    Some((path, name, family))
}

/// SHA-256 of exact UTF-8 source bytes (after the YAML scalar is decoded for inline code).
pub fn source_digest(source: &str) -> String {
    format!("{:x}", Sha256::digest(source.as_bytes()))
}

/// Check an evaluated key before looking up the operation receipt.
pub fn valid_operation_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_OPERATION_KEY_BYTES
        && !value.chars().any(char::is_control)
}

pub(crate) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.trim().is_empty()
        && !name.chars().any(char::is_control)
}

/// Validate the bounded list of distinct connection names in a function contract.
pub fn valid_connections(names: &[String]) -> bool {
    let mut seen = BTreeSet::new();
    names
        .iter()
        .all(|name| valid_name(name) && seen.insert(name))
}

pub(crate) fn digest_is_valid(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn error(code: &str, path: &str, message: impl Into<String>) -> Diagnostic {
    Diagnostic {
        code: code.into(),
        path: path.into(),
        message: Some(message.into()),
        line: 0,
        column: 0,
    }
}

const HEADER: &str = "runbook-function:v1";

/// Parse a TypeScript contract from the first block comment. Any later comment
/// or a marker in a string is ignored. Syntax checking is a separate operation.
pub fn parse_typescript_contract(source: &str) -> Result<FunctionContract, Diagnostic> {
    source_size(source)?;
    let header = source
        .strip_prefix("/* ")
        .and_then(|source| source.split_once("*/").map(|(header, _)| header))
        .ok_or_else(|| {
            header_error(
                "Expected a leading /* runbook-function:v1 block comment.",
                1,
            )
        })?;
    parse_contract(header, 1)
}

/// Compile Python and parse its first literal module docstring. The validator
/// supplies the AST-derived text and its source line, including for multiline literals.
pub fn parse_python_contract(
    source: &str,
    profile: RuntimeProfile,
    validator: &dyn SyntaxValidator,
) -> Result<FunctionContract, Diagnostic> {
    source_size(source)?;
    if profile.family() != RuntimeFamily::Python {
        return Err(error(
            "spec.function_runtime_family",
            "",
            "Select a Python profile for a .py file.",
        ));
    }
    let result = validator
        .check(profile, None, source, true)
        .map_err(|e| e.diagnostic(""))?;
    python_contract(result)
}

fn python_contract(result: SyntaxCheck) -> Result<FunctionContract, Diagnostic> {
    let doc = result.docstring.ok_or_else(|| {
        header_error(
            "Expected a literal module docstring as the first Python statement.",
            1,
        )
    })?;
    parse_contract(&doc.text, doc.line)
}

fn source_size(source: &str) -> Result<(), Diagnostic> {
    if source.len() > MAX_LIBRARY_SOURCE_BYTES {
        return Err(error(
            "spec.function_source_limit",
            "",
            "Function source exceeds 128 KiB.",
        ));
    }
    Ok(())
}

fn header_error(message: &str, line: usize) -> Diagnostic {
    Diagnostic {
        line,
        column: 1,
        ..error("spec.function_contract_header", "", message)
    }
}

fn parse_contract(header: &str, start: usize) -> Result<FunctionContract, Diagnostic> {
    let (marker, yaml) = header.split_once('\n').ok_or_else(|| {
        header_error(
            "Expected the version marker followed by a YAML contract.",
            start,
        )
    })?;
    if marker.trim_end_matches('\r') != HEADER {
        return Err(header_error(
            "The first line of the contract must be runbook-function:v1.",
            start,
        ));
    }
    let locate = |mut diagnostic: Diagnostic, spans: &BTreeMap<String, SourceSpan>| {
        if let Some(span) = spans.get(&diagnostic.path).or_else(|| spans.get("")) {
            diagnostic.line = span.line;
            diagnostic.column = span.column;
        }
        diagnostic.line = diagnostic.line.max(1) + start;
        diagnostic
    };
    let (value, spans) =
        crate::parse::parse_yaml_value(yaml).map_err(|e| locate(e, &BTreeMap::new()))?;
    let map = value
        .as_object()
        .ok_or_else(|| header_error("The contract must be a YAML mapping.", start + 1))?;
    for key in map.keys() {
        if !matches!(key.as_str(), "inputs" | "outputs" | "connections") {
            let path = format!("/{}", key.replace('~', "~0").replace('/', "~1"));
            return Err(locate(
                error(
                    "spec.function_contract_key",
                    &path,
                    "Unknown function contract field.",
                ),
                &spans,
            ));
        }
    }
    let required = |key: &str| {
        map.get(key).ok_or_else(|| {
            locate(
                error(
                    "spec.function_contract_required",
                    &format!("/{key}"),
                    format!("Declare {key}, even when empty."),
                ),
                &spans,
            )
        })
    };
    let declarations = |key: &str| {
        crate::parse_declarations(required(key)?).map_err(|mut errors| {
            let mut e = errors.remove(0);
            e.path = crate::normalize::schema_pointer(&format!("/{key}"), &e.path);
            locate(e, &spans)
        })
    };
    let inputs = declarations("inputs")?;
    let outputs = declarations("outputs")?;
    let connections = required("connections")?
        .as_array()
        .and_then(|value| {
            value
                .iter()
                .map(|v| v.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
        })
        .filter(|names| valid_connections(names))
        .ok_or_else(|| {
            locate(
                error(
                    "spec.function_connections",
                    "/connections",
                    "Use a list of distinct connection names.",
                ),
                &spans,
            )
        })?;
    Ok(FunctionContract {
        inputs,
        outputs,
        connections,
    })
}
