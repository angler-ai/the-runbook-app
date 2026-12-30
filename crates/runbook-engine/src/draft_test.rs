//! Immutable authority for a private draft and its descendants. No credential values.
use runbook_model::{AgentDirectoryEntry, Delivery, ExecutionId, RunnerLabel};
use runbook_spec::ir::{Actor, AgentTarget, NodeKind};
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DraftTest {
    pub root: ExecutionId,
    pub revision: u64,
    pub expires_at_ms: i64,
    #[serde(deserialize_with = "read_agents")]
    pub agents: Vec<AgentDirectoryEntry>,
}
// Internally tagged events buffer numbers through deserialize_any. With
// arbitrary_precision, a decimal (ceiling.max_cost_usd) arrives as a map.
// Reconstitute JSON numbers before decoding the pinned directory entries.
fn read_agents<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<AgentDirectoryEntry>, D::Error> {
    serde_json::from_value(serde_json::Value::deserialize(d)?).map_err(serde::de::Error::custom)
}
pub(crate) fn refusal_message(code: &str) -> &'static str {
    if code == "test.connection_unverified" {
        "Connection access could not be verified."
    } else {
        "This step needs write access."
    }
}
impl DraftTest {
    /// Check every declared task and approval, including nested bodies,
    /// against the same pinned hosts and network limits as runtime refusal.
    pub fn write_host(
        &self,
        ir: &runbook_spec::ir::NormalizedRunbook,
    ) -> Option<runbook_model::Diagnostic> {
        let mut nodes = vec![];
        crate::tree::collect(&ir.steps, &mut nodes);
        crate::tree::collect(&ir.finally, &mut nodes);
        nodes.into_iter().find_map(|node| {
            let (target, limits) = match &node.kind {
                NodeKind::Task(t) if t.function.is_none() => (&t.agent_target, &t.agent_limits),
                NodeKind::Approval(a) => (&a.agent_target, &a.agent_limits),
                _ => return None,
            };
            let Some(AgentTarget::Runner { agent_id, group_id, .. }) = target else {
                return None;
            };
            let agent = self.agents.iter().find(|a| {
                &a.agent_id == agent_id && a.group_id.as_str() == group_id
            })?;
            let hosts = limits.as_ref().and_then(|l| l.network.as_ref());
            let host = agent.ceiling.hosts.iter().find(|h| {
                h.label == RunnerLabel::Write && hosts.is_none_or(|v| v.contains(&h.host))
            })?;
            Some(runbook_model::Diagnostic {
                path: node.source_path.clone(),
                code: "test.write_connection".into(),
                message: format!(
                    "Draft test blocked. Step {} uses agent {} with host {} labelled write. Limit the agent to read-only hosts before testing.",
                    node.id, agent.name, host.host
                ),
                line: None,
                column: None,
            })
        })
    }

    /// Steps this test would block, in runbook order. Steps inside a called
    /// runbook are not listed.
    pub fn blocked_steps(
        &self,
        ir: &runbook_spec::ir::NormalizedRunbook,
    ) -> Vec<runbook_model::DraftTestBlock> {
        let mut nodes = vec![];
        crate::tree::collect(&ir.steps, &mut nodes);
        crate::tree::collect(&ir.finally, &mut nodes);
        nodes
            .into_iter()
            .filter_map(|node| {
                let code = self.refusal(&node.kind)?;
                Some(runbook_model::DraftTestBlock {
                    step_id: node.id.clone(),
                    title: node.title.clone().unwrap_or_else(|| node.id.clone()),
                    code: code.into(),
                    message: refusal_message(code).into(),
                })
            })
            .collect()
    }

    pub fn pinned(&self, entry: &AgentDirectoryEntry) -> bool {
        self.agents.contains(entry)
    }
    pub fn refusal(&self, kind: &NodeKind) -> Option<&'static str> {
        use runbook_model::function::FunctionConnectionPrivilege as Privilege;
        const UNKNOWN: &str = "test.connection_unverified";
        const WRITE: &str = "test.write_connection";
        const DESTRUCTIVE: &str = "test.destructive_connection";
        let (target, limits, connections) = match kind {
            NodeKind::Task(t) => {
                if t.destructive {
                    return Some(DESTRUCTIVE);
                }
                if t.idempotency_key.is_some() {
                    return Some(WRITE);
                }
                if let Some(f) = &t.function {
                    let Some(pin) = &f.execution else {
                        return Some(UNKNOWN);
                    };
                    if f.connections
                        .iter()
                        .any(|name| !pin.connections.contains_key(name))
                    {
                        return Some(UNKNOWN);
                    }
                    if pin
                        .connections
                        .values()
                        .any(|b| b.privilege == Privilege::Destructive)
                    {
                        return Some(DESTRUCTIVE);
                    }
                    return pin
                        .connections
                        .values()
                        .any(|b| b.permits_mutation || b.privilege != Privilege::Read)
                        .then_some(WRITE);
                }
                if t.agent_target.is_none() && t.actor != Actor::Agent {
                    return None;
                }
                (&t.agent_target, &t.agent_limits, t.connections.as_ref())
            }
            NodeKind::Approval(a) if a.allow_agents || a.agent_target.is_some() => {
                (&a.agent_target, &a.agent_limits, None)
            }
            _ => return None,
        };
        let Some(AgentTarget::Runner {
            agent_id, group_id, ..
        }) = target
        else {
            return Some(UNKNOWN);
        };
        let Some(agent) = self
            .agents
            .iter()
            .find(|a| &a.agent_id == agent_id && a.group_id.as_str() == group_id)
        else {
            return Some(UNKNOWN);
        };
        let ceiling = &agent.ceiling;
        // Vaults have no per-credential read label.
        if ceiling.runner_kind == Some(runbook_model::RunnerKind::Anthropic)
            && ceiling
                .anthropic_vaults
                .as_ref()
                .is_none_or(|v| !v.is_empty())
        {
            return Some(UNKNOWN);
        }
        let hosts = limits.as_ref().and_then(|l| l.network.as_ref());
        if hosts.is_some_and(|names| {
            names
                .iter()
                .any(|h| !ceiling.hosts.iter().any(|c| &c.host == h))
        }) || connections.is_some_and(|names| {
            names
                .iter()
                .any(|id| !ceiling.credentials.iter().any(|c| &c.id == id))
        }) {
            return Some(UNKNOWN);
        }
        let reach = ceiling
            .tools
            .iter()
            .map(|t| t.label)
            .chain(
                ceiling
                    .hosts
                    .iter()
                    .filter(|h| hosts.is_none_or(|v| v.contains(&h.host)))
                    .map(|h| h.label),
            )
            .chain(
                ceiling
                    .credentials
                    .iter()
                    .filter(|c| {
                        c.delivery.contains(&Delivery::Model)
                            || connections.is_none_or(|v| v.contains(&c.id))
                    })
                    .map(|c| c.label),
            )
            .max();
        match reach {
            None | Some(RunnerLabel::Read) => None,
            Some(RunnerLabel::Destructive) => Some(DESTRUCTIVE),
            _ => Some(WRITE),
        }
    }
}
impl crate::ExecutionState {
    pub fn test_refusal(&self, step: &str) -> Option<&'static str> {
        self.draft_test.as_ref()?.refusal(&self.node(step)?.kind)
    }
}
