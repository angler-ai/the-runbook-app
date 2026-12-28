//! Read-only function history. A null measurement means it was not recorded.
use super::*;

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct FunctionRun {
    pub id: String,
    pub at_ms: i64,
    pub version: Option<i64>,
    pub source: String,
    pub status: String,
    pub attempt: i64,
    pub exit_code: Option<i16>,
    pub duration_ms: Option<i64>,
    pub execution_id: Option<ExecutionId>,
    pub runbook_id: Option<String>,
    pub runbook: Option<String>,
    pub step_run_id: Option<StepRunId>,
    pub step: Option<String>,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct FunctionRunDetail {
    pub run: FunctionRun,
    pub inputs: Value,
    pub outputs: Value,
    pub logs: Vec<String>,
    pub logs_truncated: bool,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct FunctionRunMetrics {
    pub version: Option<i64>,
    pub runs: usize,
    pub failure_rate: Option<f64>,
    pub median_ms: Option<f64>,
    pub slowest_ms: Option<i64>,
    pub exit_codes: BTreeMap<String, usize>,
}

#[derive(Debug, Serialize, JsonSchema)]
pub struct FunctionRunPage {
    pub items: Vec<FunctionRun>,
    pub next_cursor: Option<String>,
    pub metrics: Vec<FunctionRunMetrics>,
    pub truncated: bool,
}

pub struct FunctionRunQuery {
    pub function_id: String,
    pub name: String,
    pub webhooks: bool,
    pub draft_actor: Option<UserId>,
    pub since: i64,
    pub status: Option<String>,
    pub version: Option<String>,
    pub runbook: Option<String>,
    pub id: Option<String>,
}

pub const MAX_FUNCTION_RUNS: usize = 10_000;
