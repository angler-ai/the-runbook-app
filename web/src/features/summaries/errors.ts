import { ApiError } from '../../api/client';

// The runner names the limit as `level:period`.
function budgetError(budget: unknown) {
  const [level, period] = typeof budget === 'string' ? budget.split(':') : [];
  const wait = period === 'month' ? 'next month' : 'tomorrow';
  const length = period === 'month' ? 'monthly' : 'daily';
  switch (level) {
    case 'assistant_user':
      return `You reached your ${length} spending limit for the assistant and summaries. Try again ${wait}, or ask an organization administrator to raise it.`;
    case 'assistant':
      return `Your organization reached its ${length} spending limit for the assistant and summaries. Try again ${wait}, or ask an organization administrator to raise it.`;
    case 'org':
    case 'group':
      return `The runner reached its ${length} spending limit. Try again ${wait}, or ask an organization administrator to raise it.`;
    default:
      return 'A spending limit for the assistant and summaries was reached. Ask an organization administrator to check the limits.';
  }
}

export function summaryError(error: unknown) {
  if (!(error instanceof ApiError))
    return 'Could not reach the server. Check your connection and try again.';
  switch (error.code) {
    case 'summaries.disabled':
      return 'Summaries are off for this organization. Ask an organization administrator to turn them on.';
    case 'assistant.budget_reached':
      return budgetError(error.body.budget);
    case 'summaries.busy':
      return 'Too many summaries are being made at once. Wait a moment, then try again.';
    case 'assistant.profile_unavailable':
      return 'The model for summaries is unavailable. Ask an organization administrator to check the Assistant settings.';
    case 'assistant.busy':
    case 'assistant.model_unavailable':
      return 'The model is busy or unavailable. Try again shortly.';
  }
  if (error.status === 403 || error.status === 404)
    return 'You no longer have access to this page. Ask an administrator for access.';
  return 'The summary could not be made. Try again shortly.';
}
