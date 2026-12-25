use runbook_model::analytics_api::*;
use serde_json::{Map, Value, json};

pub(crate) fn register(paths: &mut Map<String, Value>) {
    for route in ROUTES {
        let name = route.path.rsplit('/').next().unwrap();
        let mut params =
            vec![json!({"name":"org","in":"path","required":true,"schema":{"type":"string"}})];
        let mut param = |name: &str, required: bool, schema: Value| {
            params.push(json!({"name":name,"in":"query","required":required,"schema":schema}))
        };
        for date in ["from", "to"] {
            param(date, true, json!({"type":"string","format":"date"}));
        }
        param(
            "tz",
            false,
            json!({"type":"string","default":"UTC","description":"IANA time zone"}),
        );
        for filter in FILTERS {
            let mut item = json!({"type":"string"});
            match filter {
                "status" => item["enum"] = json!(STATUSES),
                "start_kind" => item["enum"] = json!(START_KINDS),
                _ => {}
            }
            param(filter, false, json!({"type":"array","items":item}));
        }
        match name {
            "series" => {
                param(
                    "bucket",
                    true,
                    json!({"type":"string","enum":["day","month"]}),
                );
                param(
                    "split",
                    false,
                    json!({"type":"string","enum":&DIMENSIONS[..5]}),
                );
            }
            "breakdown" => {
                param("by", true, json!({"type":"string","enum":DIMENSIONS}));
                param(
                    "sort",
                    false,
                    json!({"type":"string","enum":SORTS,"default":"total_usd"}),
                );
                param(
                    "order",
                    false,
                    json!({"type":"string","enum":["asc","desc"],"default":"desc"}),
                );
                param(
                    "limit",
                    false,
                    json!({"type":"integer","minimum":1,"maximum":1000,"default":100}),
                );
            }
            _ => {}
        }
        paths.insert(route.path.into(),json!({"get":{
            "operationId":format!("get_v1_orgs_org_analytics_{name}"),"x-implementation":"implemented",
            "description":format!("Organization analytics {name} for active owners and admins with unrestricted project access. Dates are inclusive, up to 731 days. Repeat filter parameters to match any of their values."),
            "parameters":params,"security":[{"bearerAuth":[]},{"cookieAuth":[]}],"x-required-scopes":["executions:read"],
            "responses":{
                "200":{"description":"Organization analytics","content":{"application/json":{"schema":{"$ref":format!("#/components/schemas/{}",route.response.unwrap())}}}},
                "401":crate::problem_response("Authentication required",&["auth.required","auth.invalid_credential"]),
                "403":crate::problem_response("Forbidden",&["auth.forbidden"]),
                "404":crate::problem_response("Organization unavailable",&["resource.not_found"]),
                "422":crate::problem_response("Invalid analytics parameters",&["request.invalid"]),
                "503":crate::problem_response("Analytics unavailable",&["storage.unavailable","analytics.query_timeout"])
            }
        }}));
    }
}
