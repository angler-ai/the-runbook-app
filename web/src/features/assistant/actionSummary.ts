import type { Action } from './types';

const descriptions: Record<string, string> = {
  start_execution: 'Starts a new run with these inputs.',
  test_runbook_draft: 'Starts a test run of this draft without publishing it.',
  pause_execution: 'Pauses this run until someone resumes it.',
  resume_execution: 'Resumes this paused run.',
  cancel_execution: 'Cancels this run. Work already completed is kept.',
  rerun_execution: 'Starts another run using the selected inputs.',
  continue_execution: 'Starts a new run from the selected point in this run.',
  send_execution_signal: 'Sends this signal to the run.',
  change_run_comment: 'Updates the comments on this run.',
  update_fields: 'Updates these fields on the run.',
  complete_step: 'Records this step result under your name.',
  report_step: 'Records this result for the claimed step.',
  record_late_result: 'Records a late result for this step.',
  update_checklist: 'Updates the checklist for this step.',
  append_log: 'Adds this entry to the step log.',
  claim_step: 'Claims this step for you.',
  heartbeat_step: 'Extends the current claim on this step.',
  release_step: 'Releases this step so someone else can claim it.',
  reassign_step: 'Changes who is responsible for this step.',
  request_human: 'Asks a person to take over this step.',
  save_memory: 'Saves this entry in memory.',
  update_memory: 'Updates this memory entry.',
  change_schedule: 'Changes when this runbook runs automatically.',
  push_function: 'Saves a new version of this function.',
  push_skill: 'Saves these files as a version of the skill.',
  create_runner_agent: 'Creates an agent with these settings.',
  update_runner_agent: 'Updates the agent with these settings.',
  set_runner_agent_profiles: 'Changes which model profiles this agent can use.',
  pause_runner_agent: 'Pauses the agent so it stops taking new work.',
  delete_runner_agent: 'Archives this agent.',
  propose_git_change: 'Submits these changes for review in Git.',
  cancel_git_proposal: 'Cancels the proposed Git change.',
  sync_runbooks: 'Syncs the selected runbooks with the supplied files.',
  withdraw_publish_proposal: 'Withdraws this publication request from review.',
  withdraw_runner_proposal: 'Withdraws this runner change from review.',
  create_project: 'Creates a project with these settings.',
  update_project: 'Updates the settings for this project.',
  add_project_member: 'Grants this person the selected project role.',
  remove_project_member: 'Removes this person from the project.',
  create_team: 'Creates a team with these settings.',
  add_team_member: 'Adds this person to the team.',
  remove_team_member: 'Removes this person from the team.',
  create_user: 'Creates an account for this person.',
  update_user: 'Updates this person’s account.',
  create_runner_group: 'Creates a runner group with these settings.',
  update_runner_group: 'Updates this runner group’s settings.',
  set_runner_group_projects: 'Changes which projects can use this runner group.',
  create_runner_profile: 'Creates a model profile with these settings.',
  update_runner_profile: 'Updates this model profile.',
  delete_runner_profile: 'Deletes this model profile.',
  create_runner_provider: 'Adds this model provider to the runner.',
  update_runner_provider: 'Updates this model provider’s settings.',
  delete_runner_provider: 'Removes this model provider from the runner.',
  update_runner_policy: 'Changes the runner policy for this organization.',
  discover_runner_mcp_tools: 'Checks which tools this MCP server offers.',
  label_runner_mcp_tools: 'Updates the labels on these MCP tools.',
  pin_runner_mcp_snapshot: 'Pins the runner to this set of MCP tools.',
};

export function actionSummary(action: Action) {
  const field = (key: string) => action.fields.find((f) => f.label === key)?.value;
  const revision = (key: string) => {
    const value = field(key);
    return value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))
      ? Number(value)
      : undefined;
  };
  switch (action.tool) {
    case 'save_runbook_draft': {
      const base = revision('expected_revision');
      if (base === 0) return 'Creates a new runbook as an unpublished draft.';
      if (base && Number.isSafeInteger(base + 1))
        return `Saves revision ${base + 1} of the draft. The live version doesn't change.`;
      return "Saves a draft. The live version doesn't change.";
    }
    case 'publish_runbook': {
      if (field('review_only') === 'true') return 'Reviews the draft without publishing it.';
      const version = revision('revision');
      return version
        ? `Makes revision ${version} live. New runs use it.`
        : 'Makes this draft live for new runs.';
    }
    case 'set_runbook_archive':
      return field('archived') === 'false'
        ? 'Restores this archived runbook.'
        : 'Archives this runbook.';
    default:
      return Object.hasOwn(descriptions, action.tool)
        ? descriptions[action.tool]!
        : 'Check the values, then confirm.';
  }
}
