import type { Schemas } from '../../api/client';

const VIA: Record<Schemas['VoteAuthMethod'], string> = {
  web: '',
  slack: ' in Slack',
  oauth: ' through an OAuth app',
  token: ' with an API token',
};

/** Where a person's vote was cast, when not on the web; empty for older votes. */
export function voteVia(decision: Schemas['DecisionRecord']): string {
  return decision.by === 'human' && decision.auth_method ? VIA[decision.auth_method] : '';
}
