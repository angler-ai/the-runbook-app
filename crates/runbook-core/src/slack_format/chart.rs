use super::rich::{literal, safe};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    title: String,
    categories: Option<Vec<String>>,
    series: Option<Vec<Series>>,
    segments: Option<Vec<Segment>>,
    x_label: Option<String>,
    y_label: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Series {
    name: String,
    values: Vec<Value>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Segment {
    label: String,
    value: Value,
}

pub(super) struct Chart {
    pub block: Option<Value>,
    pub table: String,
}

fn literal_values(v: &mut Value) {
    match v {
        Value::String(s) => *s = literal(s),
        Value::Array(a) => a.iter_mut().for_each(literal_values),
        Value::Object(o) => o.values_mut().for_each(literal_values),
        _ => {}
    }
}

fn label(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && literal(s).chars().count() <= max
}

fn number(v: &Value) -> bool {
    v.as_f64().is_some_and(f64::is_finite)
}

fn cell(s: &str) -> String {
    s.replace(['\r', '\n'], " ")
        .replace('\\', "\\\\")
        .replace('|', "\\|")
        .replace('`', "\\`")
        .replace('[', "\\[")
        .replace(']', "\\]")
}

fn row(table: &mut String, values: impl IntoIterator<Item = String>) {
    table.push('|');
    for value in values {
        table.push_str(&format!(" {} |", cell(&value)));
    }
    table.push('\n');
}

// Validate the displayed labels, including collisions introduced by redaction.
pub(super) fn parse(raw: &str, redact: bool) -> Option<Chart> {
    typed(raw, redact).or_else(|| {
        // Even an unfamiliar chart schema can be shown without losing keys.
        let value: Value = serde_json::from_str(raw).ok()?;
        let mut table = String::from("| Field | Data |\n| --- | --- |\n");
        if let Some(object) = value.as_object().filter(|o| !o.is_empty()) {
            for (k, v) in object {
                row(&mut table, [safe(k, redact), safe(&v.to_string(), redact)]);
            }
        } else {
            row(
                &mut table,
                ["Data".into(), safe(&value.to_string(), redact)],
            );
        }
        Some(Chart { block: None, table })
    })
}

fn typed(raw: &str, redact: bool) -> Option<Chart> {
    let input: Input = serde_json::from_str(raw).ok()?;
    let clean = |s: &str| safe(s, redact).replace(['\r', '\n'], " ");
    let title = clean(&input.title);
    let mut table = String::new();
    if !title.trim().is_empty() {
        table.push_str(&format!("**{}**\n\n", cell(&title)));
    }
    let mut valid = label(&title, 50);
    let kind = input.kind;
    let chart = if let Some(segments) = input.segments {
        if input.series.is_some()
            || input.categories.is_some()
            || input.x_label.is_some()
            || input.y_label.is_some()
            || segments.is_empty()
        {
            return None;
        }
        valid &= kind == "pie" && segments.len() <= 12;
        table.push_str("| Label | Value |\n| --- | --- |\n");
        let mut slices = vec![];
        for segment in segments {
            let name = clean(&segment.label);
            let value = segment.value;
            valid &= label(&name, 20) && number(&value) && value.as_f64().is_some_and(|n| n > 0.);
            row(&mut table, [name.clone(), clean(&value.to_string())]);
            slices.push(json!({"label":name,"value":value}));
        }
        json!({"type":"pie","segments":slices})
    } else {
        let categories: Vec<_> = input.categories?.iter().map(|s| clean(s)).collect();
        let series = input.series?;
        if series.is_empty() {
            return None;
        }
        let n = series
            .iter()
            .map(|s| s.values.len())
            .max()?
            .max(categories.len());
        // Don't expand a malformed sparse matrix into an unbounded table.
        if n.saturating_mul(series.len()) > raw.len() {
            return None;
        }
        valid &= matches!(kind.as_str(), "bar" | "area" | "line")
            && series.len() <= 12
            && (1..=20).contains(&categories.len())
            && categories.iter().all(|s| label(s, 20))
            && categories.iter().collect::<HashSet<_>>().len() == categories.len();
        let mut axis = json!({"categories":categories});
        for (key, value) in [("x_label", input.x_label), ("y_label", input.y_label)] {
            if let Some(text) = value {
                let value = clean(&text);
                valid &= label(&value, 50);
                axis[key] = json!(value);
            }
        }
        if let Some(y) = axis["y_label"].as_str() {
            table.push_str(&format!("{}\n\n", cell(y)));
        }
        let names: Vec<_> = series.iter().map(|s| clean(&s.name)).collect();
        valid &= names.iter().collect::<HashSet<_>>().len() == series.len();
        row(
            &mut table,
            std::iter::once(axis["x_label"].as_str().unwrap_or("Category").to_owned())
                .chain(names.iter().cloned()),
        );
        row(
            &mut table,
            std::iter::repeat_n("---".to_string(), names.len() + 1),
        );
        for i in 0..n {
            row(
                &mut table,
                std::iter::once(categories.get(i).cloned().unwrap_or_default()).chain(
                    series.iter().map(|s| {
                        s.values
                            .get(i)
                            .map(|v| clean(&v.to_string()))
                            .unwrap_or_default()
                    }),
                ),
            );
        }
        let mut plots = vec![];
        for (s, name) in series.iter().zip(names) {
            valid &= label(&name, 20)
                && s.values.len() == categories.len()
                && s.values.iter().all(number);
            if valid {
                let data: Vec<_> = categories
                    .iter()
                    .zip(&s.values)
                    .map(|(l, v)| json!({"label":l,"value":v}))
                    .collect();
                plots.push(json!({"name":name,"data":data}));
            }
        }
        json!({"type":kind,"axis_config":axis,"series":plots})
    };
    let block = valid.then(|| {
        let mut block = json!({"type":"data_visualization","title":title,"chart":chart});
        literal_values(&mut block);
        block
    });
    Some(Chart { block, table })
}
