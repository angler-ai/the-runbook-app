//! Immutable authority for a private draft and its descendants. No credential values.
use runbook_model::{AgentDirectoryEntry, Delivery, ExecutionId, RunnerLabel};
use runbook_spec::ir::{Actor, AgentTarget, NodeKind};
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DraftTest {
    pub root: ExecutionId,
    pub revision: u64,
    pub expires_at_ms: i64,
    pub agents: Vec<AgentDirectoryEntry>,
}
impl DraftTest {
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
