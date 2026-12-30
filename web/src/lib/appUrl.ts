// The application pages that generated text (summaries, replies, step results)
// may link to.
// Check the literal path before URL normalization. A model may suggest a
// page, but cannot supply OAuth redirects, device codes or other parameters.
const pages = [
  /^\/(?:home|tasks|search)?$/,
  /^\/x\/[\w.-]+$/,
  /^\/settings(?:\/security|\/organization(?:\/runner)?)?$/,
  /^\/p\/[\w.-]+(?:\/(?:executions|schedules|skills|settings|webhooks|memory|receipts))?$/,
  /^\/p\/[\w.-]+\/runbooks(?:\/[\w.-]+(?:\/(?:editor|runs|versions))?)?$/,
  /^\/p\/[\w.-]+\/(?:functions|publish-proposals)(?:\/[\w.-]+)?$/,
  /^\/p\/[\w.-]+\/(?:git\/reviews|functions\/create)\/[\w.-]+$/,
  /^\/p\/[\w.-]+\/agents(?:\/[\w.-]+|\/transcripts\/[\w.-]+)?$/,
  /^\/runner(?:\/[\w.-]+)?$/,
  /^\/runner(?:\/[\w.-]+)?\/(?:overview|models|budgets|policy|credentials|audit|proposals|vaults|costs)$/,
  /^\/runner(?:\/[\w.-]+)?\/(?:connections|environments)(?:\/[\w.-]+)?$/,
  /^\/runner(?:\/[\w.-]+)?\/agents(?:\/[\w.-]+(?:\/[\w.-]+|\/transcripts\/[\w.-]+)?)?$/,
];

export function safeUrl(value?: string) {
  if (!value) return;
  const raw = value.startsWith(location.origin + '/') ? value.slice(location.origin.length) : value;
  const path = raw.split(/[?#]/, 1)[0]!;
  if (
    path.split('/').some((part) => part === '.' || part === '..') ||
    /[\\\r\n\t]/.test(raw) ||
    raw.length > 2048 ||
    !pages.some((pattern) => pattern.test(path))
  )
    return;
  return location.origin + path;
}
