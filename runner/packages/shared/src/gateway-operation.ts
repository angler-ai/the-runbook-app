export interface BeginExchange {
  connection: string;
  route: string;
  request_fingerprint: string;
}

export interface ConfirmExchange {
  exchange_id: string;
  provider_ref: string;
}

export const exchangeId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

export const providerRef = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= 512 && !/\p{Cc}/u.test(value);
