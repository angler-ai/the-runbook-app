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

/** What kept a request out. A function step has a runner group and declared connections where an agent has its own list and grants. */
export type EgressLayer = 'organization' | 'group' | 'agent' | 'step' | 'environment' | 'connection' | 'step_connection';

/** For each host list: whose it is, what it's called and who can change it. */
const LISTS: Record<Exclude<EgressLayer, 'connection' | 'step_connection'>, { by: string; list: string; change: string }> = {
  organization: { by: 'organization', list: "the runner policy's Default egress",
    change: 'An organization admin can change it on the runner Policy page' },
  group: { by: 'runner group', list: "the runner group's sandbox egress",
    change: "An organization admin can change the group's sandbox.egress setting" },
  agent: { by: 'agent', list: "the agent's egress allow-list", change: "A project admin can change it in the agent's configuration" },
  step: { by: 'step', list: "the step's agent.network", change: 'Change it in the runbook and publish again' },
  environment: { by: 'environment', list: "the environment's egress",
    change: 'A runner admin can change it on the Environments page. Then publish again' },
};
const CONNECTIONS = {
  connection: 'the agent needs exactly one proxy connection for this host. Check the connections granted to the agent and to the step',
  step_connection: "the step's connection doesn't allow this. Check the connection's hosts and label, and the connections the step declares",
};

/**
 * Refused by one layer's host rules. `need` is what the layer didn't give: the
 * host at all, or the host for reads (a read-only step) or for writes. These
 * messages are fixed too, and never name the host, which the request chose.
 */
export class EgressBlocked extends HttpError {
  /** The reason on a refused CONNECT's status line, which is all some clients show. */
  readonly summary: string;
  constructor(layer: EgressLayer, need: 'host' | 'read' | 'write' = 'host') {
    const by = layer === 'connection' || layer === 'step_connection' ? 'connection' : LISTS[layer].by;
    const why = layer === 'connection' || layer === 'step_connection' ? CONNECTIONS[layer]
      : `${need === 'write' ? `${LISTS[layer].list} allows only reads from this host`
        : need === 'read' ? `this step is read-only and this host isn't allowed for reads in ${LISTS[layer].list}`
          : `this host isn't in ${LISTS[layer].list}`}. ${LISTS[layer].change}`;
    super(403, 'egress.blocked', `Runbook egress denied by the ${by}: ${why}`);
    this.summary = `Blocked by the ${by}`;
  }
}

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
  /** For a refused CONNECT's status line, in place of the standard reason phrase. */
  summary?: string;
}

/** Classify anything thrown while handling an egress request. */
export function describeEgressFailure(error: unknown): DescribedFailure {
  const described = (reason: EgressFailureReason, overrides: Partial<DescribedFailure> = {}) => ({ reason, ...FAILURES[reason], ...overrides });
  if (error instanceof EgressFailure) return described(error.reason);
  if (error instanceof HttpError) {
    if (error instanceof ConnectionLimitExceeded) return described('limit_exceeded', { message: error.message });
    if (error.code === 'egress.dns_failed') return described('dns_failure');
    if (error instanceof EgressBlocked) return described('policy_denied', { message: error.message, summary: error.summary });
    if (error.code === 'egress.draft_write_denied' || error.code === 'egress.aws_refused') return described('policy_denied', { message: error.message });
    if (error.status === 413 || error.status === 429) return described('limit_exceeded', { status: error.status });
    if (error.status < 500) return described('policy_denied');
    return described('gateway_error');
  }
  // Malformed input (JSON, base64, headers) is refused as policy, as before.
  if (error instanceof SyntaxError || error instanceof TypeError) return described('policy_denied');
  return described('gateway_error');
}
