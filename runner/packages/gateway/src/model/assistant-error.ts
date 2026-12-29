import type { AssistantError } from '@runbook/runner-shared/contracts/assistant';
import { releasedForms } from '@runbook/runner-shared/redact';

export function assistantFailure(status?: number, contextFull = false): AssistantError {
  if (contextFull && (status === 400 || status === 413))
    return { code: 'assistant.context_length', message: 'The prompt exceeds the model context limit.' };
  if (status === 400) return { code: 'assistant.request_invalid', message: 'The provider rejected the model request.' };
  if (status === 429 || (status !== undefined && status >= 500 && status < 600))
    return { code: 'assistant.model_unavailable', message: 'The model is temporarily unavailable.' };
  return { code: 'assistant.model_failed', message: 'The model call failed.' };
}

// Error bodies can echo tools, prompts and credentials. Accept known API
// classifications and request identifiers only, never arbitrary descriptions.
const classes = new Set([
  'invalid_request_error', 'authentication_error', 'billing_error', 'permission_error', 'not_found_error',
  'request_too_large', 'rate_limit_error', 'api_error', 'timeout_error', 'overloaded_error', 'gateway_error',
  'INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'NOT_FOUND',
  'RESOURCE_EXHAUSTED', 'INTERNAL', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'ABORTED', 'UNIMPLEMENTED',
]);
const requestId = /^(?:req_[A-Za-z0-9_-]{6,96}|[a-f\d]{16,64}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;

interface ProviderError {
  error?: { type?: unknown; status?: unknown };
  request_id?: unknown;
}

export function rejectionFields(error: unknown, status: number, secrets: string[]) {
  const info = error as { responseHeaders?: Record<string, string>; responseBody?: unknown; data?: ProviderError } | null;
  // The SDK's parsed schema may discard request_id or the Google status.
  let body: ProviderError | undefined;
  if (typeof info?.responseBody === 'string' && info.responseBody.length <= 64 * 1024) {
    try {
      body = JSON.parse(info.responseBody);
    } catch {
      // An HTML or malformed response still has an HTTP status.
    }
  }
  const headers = info?.responseHeaders;
  const type = [body?.error?.type, body?.error?.status, info?.data?.error?.type, info?.data?.error?.status]
    .find(value => typeof value === 'string' && classes.has(value));
  const id = [headers?.['request-id'], headers?.['x-request-id'], headers?.['x-goog-request-id'], body?.request_id, info?.data?.request_id]
    .find(value => typeof value === 'string' && requestId.test(value) &&
      !secrets.some(secret => releasedForms(secret).some(form => value.includes(form))));
  return { provider_status: status, error_class: type ?? 'unknown', provider_request_id: id };
}
