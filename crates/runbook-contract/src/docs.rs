use crate::problem_response;
use serde_json::{Value, json};

pub fn describe(path: &str, operation: &mut Value) {
    let search = path == "/v1/docs/search";
    let (summary, description, parameters, schema) = if search {
        (
            "Search the release documentation",
            "Returns up to ten hits in rank order. Use a result's path to read the page.",
            json!([{
                "name":"q","in":"query","required":true,
                "description":"Search terms (at most 1024 UTF-8 bytes). Empty text returns no hits.",
                "schema":{"type":"string","maxLength":1024}
            }]),
            json!({
                "type":"object","required":["items"],"properties":{
                    "items":{"type":"array","maxItems":10,"items":{
                        "type":"object","required":["path","title","snippet"],"properties":{
                            "path":{"type":"string"},"title":{"type":"string"},"snippet":{"type":"string"}
                        }
                    }}
                }
            }),
        )
    } else {
        (
            "Read a release documentation page",
            "Returns Markdown for a page or the first matching heading and its subsections. Use the path returned by search.",
            json!([
                {"name":"path","in":"query","required":true,"schema":{"type":"string","minLength":1}},
                {"name":"section","in":"query","description":"Heading text (case-insensitive).","schema":{"type":"string"}}
            ]),
            json!({
                "type":"object","required":["markdown"],"properties":{"markdown":{"type":"string"}}
            }),
        )
    };
    operation["summary"] = json!(summary);
    operation["description"] = json!(format!(
        "{description} Requires an authenticated session or a live personal or service token. No additional scopes required."
    ));
    operation["x-implementation"] = json!("implemented");
    operation["parameters"] = parameters;
    operation["responses"] = json!({
        "200":{"description":summary,"content":{"application/json":{"schema":schema}}},
        "400":problem_response("Missing or invalid query parameter.", &["request.invalid_query"]),
        "401":problem_response("Missing or invalid credential.", &["auth.required","auth.invalid_credential"]),
        "403":problem_response("Credential's directory user is inactive.", &["auth.forbidden"])
    });
    if !search {
        operation["responses"]["404"] = problem_response(
            "The page or heading was not found.",
            &["resource.not_found"],
        );
    }
}
