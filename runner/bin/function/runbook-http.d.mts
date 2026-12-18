export class GatewayError extends Error {
  readonly code: 'policy_denied' | 'transport' | 'limit_exceeded' | 'function.source_read_changed';
}
/** A keyed write was not confirmed. After a send, its outcome is unknown. */
export class ReceiptError extends Error {
  readonly response?: Response;
}
export interface RequestOptions {
  headers?: Record<string, string | string[]>;
  body?: string | Uint8Array;
  json?: unknown;
  auth_placeholder?: string;
}
/** Present when the route's request policy declares a receipt rule. */
export interface DeclaredReceipt {
  /** True once the gateway recorded the receipt itself. */
  confirmed: boolean;
  /** Absent when the response did not match the rule. */
  provider_ref?: string;
  /** Decimal count of changed rows or items, when the provider reports one. */
  affected_rows?: string;
}
export interface Response {
  status: number;
  headers: Record<string, string[]>;
  body: Uint8Array;
  exchange_id?: string;
  receipt?: DeclaredReceipt;
  json(): unknown;
}
export interface Operation {
  reference: string;
  provider_ref?: string;
}
export interface Receipt {
  provider_ref: string;
  /** A number, or a decimal string above 2^53 - 1. */
  affected_rows?: number | string;
  /** True on a retry after confirmation: nothing was sent. */
  replayed: boolean;
  response?: Response;
}
export function request(connection: string, method: string, url: string, options?: RequestOptions): Promise<Response>;
export function record_receipt(exchange_id: string, provider_ref: string): Promise<void>;
export function keyedWrite(operation: Operation | null, connection: string, method: string, url: string, options?: RequestOptions,
  confirm?: { providerRef?: (response: Response) => string | Promise<string> }): Promise<Receipt>;
export function credentialPlaceholder(connection: string): Promise<string>;
export function sourceExecution(): Promise<unknown>;
export function sourceExecutionReport(): Promise<unknown>;
