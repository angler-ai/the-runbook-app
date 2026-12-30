pub mod admin;
pub mod agent;
pub mod api;
pub mod apps;
pub mod archive;
pub mod auth;
pub mod authoring;
pub mod cliutil;
pub mod config;
pub mod control;
pub mod credstore;
pub mod diff;
pub mod docgen;
pub mod docs;
pub mod enrollment;
pub mod evidence;
pub mod exec;
pub mod function;
pub mod host;
pub mod keychain;
pub mod logins;
pub mod mcp;
pub mod me;
pub mod memory;
pub mod reports;
pub mod selector;
pub mod server;
pub mod session;
pub mod skill;
pub mod sse;
pub mod summary;
pub mod sync;
pub mod tokens;
pub mod triggers;
pub mod validate;
pub mod version;
pub mod webhooks;

use serde_json::{Map, Value};

/// `key=value` pairs; a value that parses as JSON keeps its type.
pub fn parse_key_value_pairs(pairs: &[String]) -> Result<Map<String, Value>, String> {
    let mut map = Map::new();
    for pair in pairs {
        let (k, v) = pair
            .split_once('=')
            .ok_or_else(|| format!("invalid key=value pair: '{pair}'"))?;
        let parsed_val = match serde_json::from_str::<Value>(v) {
            Ok(json_val) => json_val,
            Err(_) => Value::String(v.to_string()),
        };
        map.insert(k.to_string(), parsed_val);
    }
    Ok(map)
}

/// Interpret implicit inputs using the published schema. Explicit JSON
/// overrides type inference and uses the same duplicate-key check.
pub fn parse_run_inputs(
    implicit: &[String],
    explicit: &[String],
    schema: &Value,
) -> Result<Map<String, Value>, String> {
    let mut map = Map::new();
    for (json, pairs) in [(false, implicit), (true, explicit)] {
        for pair in pairs {
            let (key, value) = pair
                .split_once('=')
                .filter(|(key, _)| !key.is_empty())
                .ok_or("expected an input in key=value form")?;
            if map.contains_key(key) {
                return Err(format!(
                    "duplicate input '{key}' in --input or --input-json"
                ));
            }
            let ty = &schema["properties"][key]["type"];
            let string_only = ty == "string"
                || ty
                    .as_array()
                    .is_some_and(|types| types.len() == 1 && types[0] == "string");
            let value = if json {
                serde_json::from_str(value)
                    .map_err(|_| format!("--input-json for '{key}' requires a valid JSON value"))?
            } else if string_only {
                Value::String(value.into())
            } else {
                serde_json::from_str(value).unwrap_or_else(|_| Value::String(value.into()))
            };
            map.insert(key.into(), value);
        }
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn run_inputs_preserve_literal_strings_and_allow_explicit_json() {
        let schema = json!({"properties":{"id":{"type":"string"},"count":{"type":"number"}}});
        let args = [
            "id=001=west".into(),
            "count=42".into(),
            "active=true".into(),
        ];
        assert_eq!(
            parse_run_inputs(&args, &["name=\"007\"".into()], &schema).unwrap(),
            json!({"id":"001=west","count":42,"active":true,"name":"007"})
                .as_object()
                .unwrap()
                .clone()
        );
        assert_eq!(
            parse_run_inputs(&["id=null".into()], &[], &schema).unwrap()["id"],
            "null"
        );
        assert!(
            parse_run_inputs(&args, &["id=2".into()], &schema)
                .unwrap_err()
                .contains("duplicate")
        );
        assert!(
            parse_run_inputs(&[], &["id=hello".into()], &schema)
                .unwrap_err()
                .contains("JSON")
        );
    }
}

pub mod runner;
