import type { ClaudeEffort } from '../claude-settings.ts';
import type { Delivery } from '../contracts/core.ts';
import type { SandboxSize } from '../contracts/internal.ts';
import type { components } from '../core-client.ts';

export interface RunnerStep {
  profile: string;
  provider?: string;
  model?: string;
  effort?: ClaudeEffort;
  task_budget?: boolean;
  mid_conversation_system?: boolean;
  max_output_tokens: number;
  credentials: { credential_id: string; delivery: Delivery }[];
  instructions: string;
  skill_pins?: components['schemas']['RunnerSkillPin'][];
  limits: { max_tokens: number; timeout_s: number; max_cost_usd?: number; max_turns?: number; idle_timeout_s?: number;
    tool_timeout_s?: number; stream_stall_s?: number };
  size: SandboxSize;
  has_mcp: boolean;
  environment?: { image: string | null; has_setup: boolean };
}
