//! Project-scoped metric reads. Values are intentionally not Debug.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Default)]
pub struct MetricsQuery {
    pub from: String,
    pub to: String,
    pub tz: String,
    pub bucket: String,
    pub status: Vec<String>,
    pub version: Vec<i64>,
    pub key: Option<String>,
    pub date: Option<String>,
    pub before: Option<String>,
}
impl MetricsQuery {
    pub fn valid_dates(&self) -> bool {
        let range = crate::analytics_api::AnalyticsQuery {
            from: self.from.clone(),
            to: self.to.clone(),
            ..Default::default()
        };
        range.valid_dates()
            && self.date.as_ref().is_none_or(|v| {
                v.len() == 10
                    && !v.starts_with("0000")
                    && v.parse::<chrono::NaiveDate>()
                        .is_ok_and(|d| d.to_string() == *v)
                    && (self.bucket != "month" || v.ends_with("-01"))
            })
    }
}
#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum MetricBucket {
    Day,
    Month,
    Run,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct RunMetrics {
    pub bucket: MetricBucket,
    /// Exclusive server clock boundary for the rolling 24-hour view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<i64>,
    pub metrics: Vec<Metric>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum MetricType {
    Integer,
    Number,
    Duration,
    Boolean,
    Enum,
}
#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum MetricValue {
    Number(f64),
    Boolean(bool),
    Option(String),
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct MetricLatest {
    pub value: MetricValue,
    pub at_ms: i64,
    pub execution_id: String,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct Metric {
    pub key: String,
    pub step_id: String,
    pub output: String,
    pub title: String,
    pub unit: Option<String>,
    pub r#type: MetricType,
    pub options: Option<Vec<String>>,
    pub count: i64,
    pub latest: Option<MetricLatest>,
    pub points: Vec<MetricPoint>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct MetricPoint {
    /// Individual observation for bucket=run. Equal timestamps remain distinct.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<MetricEntry>,
    pub date: String,
    pub count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub true_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, i64>>,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct MetricEntry {
    pub execution_id: String,
    pub step_run_id: String,
    pub version: u32,
    pub value: MetricValue,
    pub at_ms: i64,
}
#[derive(Serialize, Deserialize, JsonSchema)]
pub struct MetricValues {
    pub values: Vec<MetricEntry>,
    pub next: Option<String>,
}
