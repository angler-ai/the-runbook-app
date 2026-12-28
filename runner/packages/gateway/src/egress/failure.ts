// Why a sandbox's egress request failed, as the agent (proxy responses), a
// function (the SDK's JSON reply) and the transcript see it. Each reason has
// a fixed message: nothing from the upstream, the request or a credential is
// ever included, since substituted secrets can appear in upstream errors.
import type { ConnectionLimits } from '@runbook/runner-shared/contracts/internal';
import { HttpError } from '@runbook/runner-shared/http';

export type EgressFailureReason =
  | 'policy_denied'
  | 'access_ended'
  | 'dns_failure'
  | 'upstream_timeout'
  | 'upstream_unreachable'
  | 'response_too_large'
  | 'limit_exceeded'
  | 'gateway_error';

/** The function SDK's closed set of codes (runner/bin/function): older SDKs read only these. */
export type EgressSdkCode = 'policy_denied' | 'limit_exceeded' | 'transport';

const FAILURES: Record<EgressFailureReason, { status: number; code: EgressSdkCode; message: string }> = {
  policy_denied: { status: 403, code: 'policy_denied',
    message: "Runbook egress denied: the step's network, connection or request policy does not allow this request" },
  access_ended: { status: 403, code: 'policy_denied',
    message: "Runbook egress denied: the step's claim or credential ended during the request" },
  dns_failure: { status: 502, code: 'transport', message: 'Runbook egress failed: the destination host name could not be resolved' },
  upstream_timeout: { status: 504, code: 'transport', message: 'Runbook egress failed: the destination did not respond in time' },
  upstream_unreachable: { status: 502, code: 'transport',
    message: 'Runbook egress failed: could not connect to the destination (connection refused or reset, or TLS failed)' },
  response_too_large: { status: 502, code: 'limit_exceeded', message: "Runbook egress failed: the destination's response exceeded the size limit" },
  limit_exceeded: { status: 413, code: 'limit_exceeded', message: 'Runbook egress limit exceeded (request size, call count, transfer or concurrency)' },
  gateway_error: { status: 502, code: 'transport', message: 'Runbook egress failed: the gateway could not complete the request' },
};

export class ConnectionLimitExceeded extends HttpError {
  constructor(limits: ConnectionLimits) {
    super(413, 'egress.connection_limit',
      `Managed connection limit exceeded (${limits.requests} requests, ${limits.response_bytes} response bytes)`);
  }
}

export class EgressFailure extends HttpError {
  readonly reason: EgressFailureReason;
  constructor(reason: EgressFailureReason) {
    const failure = FAILURES[reason];
    super(failure.status, `egress.${reason}`, failure.message);
    this.reason = reason;
  }
}

/** A failure while sending to or reading from the destination: a timeout, the step ending, or a connection error. */
export function upstreamFailure(error: unknown, signal: AbortSignal): HttpError {
  if (error instanceof HttpError) return error;
  if (signal.aborted) {
    const reason: unknown = signal.reason;
    return new EgressFailure(reason instanceof Error && reason.name === 'TimeoutError' ? 'upstream_timeout' : 'access_ended');
  }
  return new EgressFailure('upstream_unreachable');
}

export interface DescribedFailure {
  reason: EgressFailureReason;
  status: number;
  code: EgressSdkCode;
  message: string;
}

/** Classify anything thrown while handling an egress request. */
export function describeEgressFailure(error: unknown): DescribedFailure {
  const described = (reason: EgressFailureReason, overrides: Partial<DescribedFailure> = {}) => ({ reason, ...FAILURES[reason], ...overrides });
  if (error instanceof EgressFailure) return described(error.reason);
  if (error instanceof HttpError) {
    if (error instanceof ConnectionLimitExceeded) return described('limit_exceeded', { message: error.message });
    if (error.code === 'egress.dns_failed') return described('dns_failure');
    if (error.code === 'egress.draft_write_denied') return described('policy_denied', { message: error.message });
    if (error.status === 413 || error.status === 429) return described('limit_exceeded', { status: error.status });
    if (error.status < 500) return described('policy_denied');
    return described('gateway_error');
  }
  // Malformed input (JSON, base64, headers) is refused as policy, as before.
  if (error instanceof SyntaxError || error instanceof TypeError) return described('policy_denied');
  return described('gateway_error');
}
