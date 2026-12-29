//! A reasoning signature is valid only under the exact preceding request.
//! The system and tools are fixed for the whole turn. Across turns, compare
//! the digest before appending anything to a previously signed prompt.
use super::*;

pub struct Prefix {
    pub catalog: tools::Catalog,
    pub tools: Value,
    pub system: Value,
    pub digest: String,
}

impl Prefix {
    pub fn new(cfg: &AssistantSettings, model: Option<&str>, limits: assistant::Limits) -> Self {
        let catalog = tools::Catalog::new();
        let tools = json!(catalog.definitions());
        let system = json!({"role":"system","content":guides::system(&cfg.instructions)});
        let mut inputs = json!([
            1,
            cfg.runner_id,
            cfg.runner_group_id,
            cfg.profile_id,
            model,
            cfg.effort,
            limits,
            tools,
            system
        ]);
        inputs.sort_all_objects();
        let digest = runbook_core::signing::body_hash(inputs.to_string().as_bytes());
        Self {
            catalog,
            tools,
            system,
            digest,
        }
    }

    // Rebuild only the portable part of each message. Never recurse into
    // user data, tool arguments or results to remove similarly named fields.
    fn portable(&self, prompt: &mut Vec<Value>) {
        prompt.retain_mut(|m| {
            let Some(parts) = m["content"].as_array_mut() else {
                return false;
            };
            parts.retain_mut(|p| {
                let Some(fields) = p.as_object_mut() else {
                    return false;
                };
                fields.retain(|k, _| {
                    matches!(
                        k.as_str(),
                        "type" | "text" | "toolCallId" | "toolName" | "input" | "output"
                    )
                });
                match p["type"].as_str() {
                    Some("text") => true,
                    Some("tool-call" | "tool-result") => {
                        // Older conversations used dynamically loaded tools.
                        if !self
                            .tools
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|d| d["name"] == p["toolName"])
                        {
                            if p["type"] == "tool-call" {
                                p["input"] = json!({"name":p["toolName"],"input":p["input"]});
                            }
                            p["toolName"] = json!("use_tool");
                        }
                        true
                    }
                    _ => false,
                }
            });
            !parts.is_empty()
        });
    }

    pub async fn reset(&self, state: &mut Turn, store: &Store, lease: &str) -> Result<()> {
        state.usage = None;
        if !state.prompt.is_empty() {
            self.portable(&mut state.prompt);
            store.checkpoint(lease, &state.prompt).await?;
        }
        Ok(())
    }
}

pub fn has_provider_state(prompt: &[Value]) -> bool {
    prompt
        .iter()
        .flat_map(|m| m["content"].as_array().into_iter().flatten())
        .any(|p| p["type"] == "reasoning" || p.get("providerOptions").is_some())
}

// Trim about half the turns at once. For a single long tool loop, keep
// the user request and at least the newest complete call/result exchange.
pub fn trim(prompt: &mut Vec<Value>) -> bool {
    let starts = |role: &str| {
        prompt
            .iter()
            .enumerate()
            .filter_map(|(i, m)| (m["role"] == role).then_some(i))
            .collect::<Vec<_>>()
    };
    let turns = starts("user");
    if turns.len() > 1 {
        prompt.drain(..turns[turns.len() / 2]);
        return true;
    }
    let calls = starts("assistant");
    if calls.len() > 1 {
        prompt.drain(1..calls[calls.len() / 2]);
        return true;
    }
    false
}

pub fn fits(bytes: u64, usage: Option<assistant::ContextUsage>, limits: assistant::Limits) -> bool {
    // Estimate one token per three unmeasured UTF-8 bytes. The provider
    // can still reject a dense prompt, in which case we trim once.
    // On a profile change there is no comparable earlier measurement.
    let tokens = usage.map_or(bytes.div_ceil(3), |u| {
        u.used
            .saturating_add(bytes.saturating_sub(u.request_bytes).div_ceil(3))
    });
    bytes <= 8 * 1024 * 1024
        && limits
            .context_window
            .is_none_or(|window| tokens.saturating_add(limits.output()) <= window)
}

#[test]
fn counts_measured_tokens_and_only_estimates_the_delta() {
    let limits = assistant::Limits {
        context_window: Some(200_000),
        max_output_tokens: Some(32_000),
    };
    assert!(fits(3 * 65536, None, limits));
    let last = assistant::ContextUsage {
        used: 167_999,
        window: limits.context_window,
        request_bytes: 200_000,
        max_output_tokens: limits.max_output_tokens,
    };
    assert!(fits(200_003, Some(last), limits));
    assert!(!fits(200_004, Some(last), limits));
}
