//! Organization analytics wire contract.
use crate::PublicRoute;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
pub const ROUTES: [PublicRoute; 8] = [
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/analytics/summary",
        request: None,
        response: Some("AnalyticsSummary"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/analytics/series",
        request: None,
        response: Some("AnalyticsSeries"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/analytics/breakdown",
        request: None,
        response: Some("AnalyticsBreakdown"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/analytics/runs",
        request: None,
        response: Some("AnalyticsRuns"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/analytics/delivery",
        request: None,
        response: Some("CostReportSettings"),
        status: 200,
    },
    PublicRoute {
        method: "PUT",
        path: "/v1/orgs/{org}/analytics/delivery",
        request: Some("CostReportSettings"),
        response: Some("CostReportSettings"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/projects/{project}/function-capacity",
        request: None,
        response: Some("FunctionCapacity"),
        status: 200,
    },
    PublicRoute {
        method: "PUT",
        path: "/v1/orgs/{org}/projects/{project}/function-capacity",
        request: Some("FunctionCapacity"),
        response: Some("FunctionCapacity"),
        status: 200,
    },
];
#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(extend("required" = ["slots"]))]
pub struct FunctionCapacity {
    pub slots: Option<i32>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CostReportSettings {
    pub channel: String,
    pub cadence: String,
    pub tz: String,
    pub alert: bool,
    pub multiplier: f64,
    pub minimum_usd: f64,
    pub last_error: Option<String>,
    pub failed_at_ms: Option<i64>,
    pub sent_at_ms: Option<i64>,
}
impl Default for CostReportSettings {
    fn default() -> Self {
        Self {
            channel: String::new(),
            cadence: "weekly".into(),
            tz: "UTC".into(),
            alert: true,
            multiplier: 2.,
            minimum_usd: 10.,
            last_error: None,
            failed_at_ms: None,
            sent_at_ms: None,
        }
    }
}
#[derive(Default, Clone)]
pub struct Drill {
    pub key: Option<String>,
    pub date: Option<String>,
    pub before: Option<String>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct AnalyticsRuns {
    pub total: i64,
    pub deleted: i64,
    pub untied_usd: f64,
    pub items: Vec<AnalyticsRunEntry>,
    pub next_cursor: Option<String>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct AnalyticsRunEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slack_feedback: Option<crate::SlackFeedback>,
    pub title: String,
    pub runbook_title: String,
    pub started_at_ms: Option<i64>,
    pub id: String,
    #[schemars(with = "crate::ExecutionStatus")]
    pub status: String,
    pub deleted: bool,
}
pub const FILTERS: [&str; 7] = [
    "project",
    "runbook",
    "runner_group",
    "agent",
    "model",
    "status",
    "start_kind",
];
pub const DIMENSIONS: [&str; 8] = [
    "project",
    "runbook",
    "runner_group",
    "agent",
    "model",
    "step",
    "start_kind",
    "status",
];
pub const SORTS: [&str; 19] = [
    "runs",
    "succeeded",
    "failed",
    "cancelled",
    "success_rate",
    "duration_p50_ms",
    "duration_p95_ms",
    "model_usd",
    "compute_usd",
    "total_usd",
    "cost_per_run_usd",
    "share",
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "step_runs",
    "step_failures",
    "attempts",
    "approval_wait_p50_ms",
];
pub const START_KINDS: [&str; 7] = [
    "person", "agent", "token", "schedule", "webhook", "call", "other",
];
pub const STATUSES: [&str; 7] = [
    "queued",
    "running",
    "waiting",
    "paused",
    "succeeded",
    "failed",
    "cancelled",
];
#[derive(Clone)]
pub struct AnalyticsQuery {
    pub drill: Option<Drill>,
    pub from: String,
    pub to: String,
    pub tz: String,
    /// In FILTERS order. Empty lists do not restrict results.
    pub filters: [Vec<String>; 7],
    pub bucket: Option<String>,
    pub split: Option<String>,
    pub by: Option<String>,
    pub sort: String,
    pub asc: bool,
    pub limit: usize,
}
impl Default for AnalyticsQuery {
    fn default() -> Self {
        Self {
            drill: None,
            from: String::new(),
            to: String::new(),
            tz: "UTC".into(),
            filters: Default::default(),
            bucket: None,
            split: None,
            by: None,
            sort: "total_usd".into(),
            asc: false,
            limit: 100,
        }
    }
}
impl AnalyticsQuery {
    pub fn valid_dates(&self) -> bool {
        let parse = |v: &str| {
            v.parse::<chrono::NaiveDate>()
                .ok()
                .filter(|d| v.len() == 10 && !v.starts_with("0000") && d.to_string() == v)
        };
        matches!((parse(&self.from),parse(&self.to)),(Some(a),Some(b)) if (0..731).contains(&(b-a).num_days()))
    }
}

#[derive(Serialize, Deserialize, JsonSchema)]
pub struct AnalyticsSummary {
    pub from: String,
    pub to: String,
    pub tz: String,
    pub current: AnalyticsPeriod,
    pub previous: AnalyticsPeriod,
    pub data_since: Option<String>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct AnalyticsPeriod {
    pub runs: u64,
    pub finished: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub success_rate: Option<f64>,
    pub duration_p50_ms: Option<f64>,
    pub duration_p95_ms: Option<f64>,
    pub model_usd: f64,
    pub compute_usd: f64,
    #[serde(default)]
    pub assistant_usd: f64,
    /// Page summaries. Included in total_usd, not in assistant_usd or model_usd.
    #[serde(default)]
    pub summaries_usd: f64,
    pub total_usd: f64,
    pub cost_per_run_usd: Option<f64>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub untied_usd: f64,
    pub approval_wait_p50_ms: Option<f64>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct AnalyticsSeries {
    pub bucket: String,
    pub split: Option<String>,
    pub points: Vec<AnalyticsPoint>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct AnalyticsPoint {
    pub date: String,
    pub key: Option<String>,
    pub label: Option<String>,
    pub runs: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub model_usd: f64,
    pub compute_usd: f64,
    #[serde(default)]
    pub assistant_usd: f64,
    /// Page summaries. Included in total_usd, not in assistant_usd or model_usd.
    #[serde(default)]
    pub summaries_usd: f64,
    pub total_usd: f64,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct AnalyticsBreakdown {
    pub by: String,
    pub truncated: bool,
    pub items: Vec<AnalyticsItem>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct AnalyticsItem {
    pub key: String,
    pub label: String,
    pub runbook_id: Option<String>,
    pub runbook_label: Option<String>,
    pub project_id: Option<String>,
    pub project_label: Option<String>,
    pub runs: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub success_rate: Option<f64>,
    pub duration_p50_ms: Option<f64>,
    pub duration_p95_ms: Option<f64>,
    pub model_usd: f64,
    pub compute_usd: f64,
    #[serde(default)]
    pub assistant_usd: f64,
    /// Page summaries. Included in total_usd, not in assistant_usd or model_usd.
    #[serde(default)]
    pub summaries_usd: f64,
    pub total_usd: f64,
    pub cost_per_run_usd: Option<f64>,
    pub share: f64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub step_runs: Option<u64>,
    pub step_failures: Option<u64>,
    pub attempts: Option<u64>,
    pub approval_wait_p50_ms: Option<f64>,
}
