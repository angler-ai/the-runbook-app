export class GatewayError extends Error {
  readonly code: 'policy_denied' | 'transport' | 'limit_exceeded';
}
export interface RequestOptions {
  headers?: Record<string, string | string[]>;
  body?: string | Uint8Array;
  json?: unknown;
  auth_placeholder?: string;
}
export interface Response {
  status: number;
  headers: Record<string, string[]>;
  body: Uint8Array;
  exchange_id?: string;
  json(): unknown;
}
export function request(connection: string, method: string, url: string, options?: RequestOptions): Promise<Response>;
export function record_receipt(exchange_id: string, provider_ref: string): Promise<void>;
export function credentialPlaceholder(connection: string): Promise<string>;
export function sourceExecution(): Promise<unknown>;
export function sourceExecutionReport(): Promise<unknown>;
