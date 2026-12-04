//! PostgreSQL-only function feature boundary shared by the HTTP hosts.
use crate::{Request, directory::match_path, problem::Response};
use serde_json::Value;

pub fn path_is_native(path: &str) -> bool {
    runbook_model::FUNCTION_ROUTES
        .iter()
        .any(|route| match_path(route.path, path).is_some())
}

pub fn unsupported(id: &str, feature: &str) -> Response {
    let mut response = Response::error(501, "edition.unsupported", id);
    response.body["detail"] =
        format!("{feature} are available only on the self-hosted PostgreSQL edition.").into();
    response
}

pub(crate) fn source_uses_functions(source: &str) -> bool {
    runbook_spec::parse(source).is_ok_and(|spec| spec.function_feature_path().is_some())
}

pub fn sync_uses_functions(body: &Value) -> bool {
    body.get("dependencies").is_some_and(|deps| match deps {
        Value::Null => false,
        Value::Array(values) => !values.is_empty(),
        Value::Object(entries) => !entries.is_empty(),
        _ => true,
    }) || body
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|file| {
            file.get("path")
                .and_then(Value::as_str)
                .is_some_and(|p| p.ends_with(".py") || p.ends_with(".ts"))
                || file
                    .get("source")
                    .and_then(Value::as_str)
                    .is_some_and(source_uses_functions)
        })
}

pub(crate) fn shared_request(r: &Request) -> Option<Response> {
    let feature = if r.method == "POST"
        && match_path("/v1/projects/{p}/sync", &r.path).is_some()
        && sync_uses_functions(&r.body)
    {
        "Function steps and Git dependency uploads"
    } else if matches!(r.method.as_str(), "POST" | "PATCH")
        && (r.path == "/runner/v1/credentials"
            || match_path("/runner/v1/credentials/{credential_id}", &r.path).is_some()
            || match_path("/v1/runners/{ri}/proxy/runner/v1/credentials", &r.path).is_some()
            || match_path(
                "/v1/runners/{ri}/proxy/runner/v1/credentials/{credential_id}",
                &r.path,
            )
            .is_some())
        && (r.body["type"] == "google-identity"
            || r.body["body"]["type"] == "google-identity"
            || r.body["body"]["config"]["type"] == "google-identity")
    {
        "Google identity connections"
    } else {
        return None;
    };
    Some(unsupported(&r.request_id, feature))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sync_detects_nested_functions_and_preserves_yaml_only_requests() {
        let yaml = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: fixture}\nspec:\n  steps: [{id: ok, kind: instruction, instructions: ok}]\n  finally:\n    - id: cleanup\n      run: {runtime: python, script: pass}\n";
        assert!(sync_uses_functions(
            &json!({"files": [{"path": "book.yaml", "source": yaml}]})
        ));
        assert!(sync_uses_functions(
            &json!({"files": [{"path": "reply.ts"}]})
        ));
        assert!(sync_uses_functions(
            &json!({"dependencies": [{"kind": "skill"}]})
        ));
        assert!(!sync_uses_functions(
            &json!({"dependencies": [], "files": []})
        ));
    }
}
