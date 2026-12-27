use runbook_engine::{ExecutionState, StepState};
use runbook_model::StepRunId;
use runbook_spec::{DataSchema, DataType};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(serde::Serialize)]
pub struct MetricDefinition {
    pub series: String,
    pub step_id: String,
    pub output: String,
    pub kind: &'static str,
    pub unit: Option<String>,
    pub title: Option<String>,
    pub options: Option<Vec<String>>,
}
impl MetricDefinition {
    pub fn new(step: &str, output: &str, schema: &DataSchema) -> Option<Self> {
        let spec = schema.metric.as_ref()?;
        let (kind, options) = match &schema.kind {
            DataType::Integer => ("integer", None),
            DataType::Number => ("number", None),
            DataType::Duration => ("duration", None),
            DataType::Boolean => ("boolean", None),
            DataType::Enum { options } => ("enum", Some(options.clone())),
            _ => return None,
        };
        let bytes = serde_json::to_vec(&(step, output, kind, &spec.unit)).ok()?;
        Some(Self {
            series: format!("{:x}", Sha256::digest(bytes)),
            step_id: step.into(),
            output: output.into(),
            kind,
            unit: spec.unit.clone(),
            title: spec.title.clone(),
            options,
        })
    }
}
#[derive(serde::Serialize)]
pub struct MetricFact {
    pub step_run_id: StepRunId,
    pub at_ms: i64,
    #[serde(flatten)]
    pub definition: MetricDefinition,
    pub value: Value,
}
fn value(kind: &DataType, v: &Value) -> Option<Value> {
    // All integer-valued metrics must round-trip through the browser.
    const SAFE: u64 = (1 << 53) - 1;
    Some(match kind {
        DataType::Integer => {
            let n = runbook_spec::schema::integer_value(v)?;
            if n.unsigned_abs() > SAFE {
                return None;
            }
            n.into()
        }
        DataType::Number => {
            let n = v.as_f64()?;
            if !n.is_finite() || n.fract() == 0. && n.abs() > SAFE as f64 {
                return None;
            }
            n.into()
        }
        DataType::Duration => {
            let n = runbook_spec::parse_duration_millis(v.as_str()?)?;
            if n > SAFE {
                return None;
            }
            n.into()
        }
        DataType::Boolean => v.as_bool()?.into(),
        DataType::Enum { options }
            if v.as_str().is_some_and(|s| options.iter().any(|o| o == s)) =>
        {
            v.clone()
        }
        _ => return None,
    })
}
pub(super) fn collect(
    s: &ExecutionState,
    step: &StepState,
    sr: &StepRunId,
    out: &mut Vec<MetricFact>,
) {
    let Some(at_ms) = step.finished_at_ms else {
        return;
    };
    let Some(outputs) = s.node(&step.step_id).and_then(|n| n.metric_declarations()) else {
        return;
    };
    for (name, v) in &step.outputs {
        let Some(schema) = outputs.get(name) else {
            continue;
        };
        let Some(definition) = MetricDefinition::new(&step.node_id, name, schema) else {
            continue;
        };
        if let Some(value) = value(&schema.kind, v) {
            out.push(MetricFact {
                step_run_id: sr.clone(),
                at_ms,
                definition,
                value,
            })
        }
    }
}
