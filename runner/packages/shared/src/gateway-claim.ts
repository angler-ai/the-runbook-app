import type { GrantClaims, Label } from './contracts/core.ts';
import { jsonObject } from './request-policy.ts';

export interface ReviewedConnection {
  connection_id: string;
  fingerprint: string;
  privilege: Label;
  permits_mutation: boolean;
}

interface GatewayFunctionClaim {
  protocol_version: 1;
  project_id: string;
  claim_id: string;
  generation: number;
  deadline_ms: number;
  purpose: { kind: 'published' | 'draft_test' } | { kind: 'invocation'; invocation_id: string };
  execution: { group_id: string; connections: Record<string, ReviewedConnection> };
}

/** Only callers with verified claims may consume these signed gateway facts. */
export function gatewayClaim(claims: Pick<GrantClaims, 'project_id' | 'group_id' | 'reach'> &
  Partial<Pick<GrantClaims, 'claim_id' | 'generation' | 'step_deadline_ms' | 'sub'>>) {
  const input = claims as typeof claims & {
    function?: GatewayFunctionClaim;
    operation?: { reference: string; provider_ref?: string };
  };
  if (input.function !== undefined) {
    const fn = input.function;
    if (!fn || fn.protocol_version !== 1 || fn.project_id !== claims.project_id || fn.claim_id !== claims.claim_id ||
        fn.generation !== claims.generation || fn.deadline_ms !== claims.step_deadline_ms ||
        !Number.isSafeInteger(fn.deadline_ms) || fn.execution?.group_id !== claims.group_id ||
        !['published', 'draft_test', 'invocation'].includes(fn.purpose?.kind) ||
        (fn.purpose.kind === 'invocation' && (!fn.purpose.invocation_id || fn.purpose.invocation_id !== claims.sub)) || !jsonObject(fn.execution.connections) ||
        Object.keys(fn.execution.connections).length > 8 ||
        !Object.values(fn.execution.connections).every((pin) => pin && typeof pin.connection_id === 'string' &&
          /^[a-f0-9]{64}$/.test(pin.fingerprint) && ['read', 'write', 'destructive'].includes(pin.privilege) &&
          typeof pin.permits_mutation === 'boolean')) throw new Error('invalid function capability');
  }
  if (input.operation !== undefined && (!input.operation || typeof input.operation.reference !== 'string' ||
      !input.operation.reference || (input.operation.provider_ref !== undefined && typeof input.operation.provider_ref !== 'string'))) {
    throw new Error('invalid operation capability');
  }
  return {
    function: input.function,
    operation: input.operation,
    keyed: input.operation !== undefined,
    readOnly: claims.reach === 'read' || input.function?.purpose.kind === 'draft_test' || input.operation?.provider_ref !== undefined,
  };
}

export function allowsLabel(label: unknown, destructive: boolean, readOnly: boolean): label is Label {
  return label === 'read' || (!readOnly && (label === 'write' || (label === 'destructive' && destructive)));
}

/**
 * Whether `next` is `prev` after the core confirmed its keyed write: the same
 * operation reference gains a provider_ref, which makes the claim read-only.
 * Every other field must be unchanged. This is the only change a renewal may make.
 */
export function confirmsKeyedWrite(prev: ReturnType<typeof gatewayClaim>, next: ReturnType<typeof gatewayClaim>): boolean {
  if (!prev.operation || prev.operation.provider_ref !== undefined || !next.operation ||
      typeof next.operation.provider_ref !== 'string' || next.operation.reference !== prev.operation.reference ||
      !next.readOnly) return false;
  const { provider_ref: _added, ...operation } = next.operation;
  return JSON.stringify({ ...next, operation, readOnly: prev.readOnly }) === JSON.stringify(prev);
}
