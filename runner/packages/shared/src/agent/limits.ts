export class StepStopped extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export class OAuthBlocked extends StepStopped {
  readonly kind: 'missing_access' | 'insufficient_scope';

  constructor(kind: OAuthBlocked['kind']) {
    super(kind === 'missing_access' ? 'missing_access: Reconnect the MCP credential.' :
      'insufficient_scope: Reconnect the MCP credential with more scopes.');
    this.kind = kind;
  }
}
