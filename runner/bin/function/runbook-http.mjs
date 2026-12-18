import { request as httpRequest } from 'node:http';

export class GatewayError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** A keyed write was not confirmed. After a send, its outcome is unknown. */
export class ReceiptError extends Error {
  constructor(message, response) {
    super(message);
    this.response = response;
  }
}

function post(path, value) {
  const socketPath = process.env.RUNBOOK_FUNCTION_SOCKET;
  if (!socketPath) throw new GatewayError('policy_denied', 'No connections are available');
  const payload = Buffer.from(JSON.stringify(value));
  if (payload.length > 384 * 1024) throw new GatewayError('limit_exceeded', 'SDK request too large');
  return new Promise((resolve, reject) => {
    const transport = () => new GatewayError('transport', 'Gateway unavailable');
    const req = httpRequest({ socketPath, path, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': payload.length },
      signal: AbortSignal.timeout(15000) }, (reply) => {
      const chunks = [];
      let length = 0;
      reply.on('error', () => reject(transport()));
      reply.on('data', (chunk) => {
        length += chunk.length;
        if (length > 1408 * 1024) {
          reject(new GatewayError('limit_exceeded', 'SDK response too large'));
          reply.destroy();
        } else chunks.push(chunk);
      });
      reply.on('end', () => {
        try {
          const body = length ? JSON.parse(Buffer.concat(chunks)) : null;
          if (reply.statusCode < 200 || reply.statusCode >= 300) {
            if (!['policy_denied', 'transport', 'limit_exceeded', 'function.source_read_changed'].includes(body?.code)) reject(transport());
            else reject(new GatewayError(body.code, body.message));
          } else resolve(body);
        } catch {
          reject(transport());
        }
      });
    });
    req.on('error', () => reject(transport()));
    req.end(payload);
  });
}

export async function request(connection, method, url, options = {}) {
  const headers = Object.fromEntries(Object.entries(options.headers ?? {})
    .map(([key, value]) => [key, Array.isArray(value) ? value : [value]]));
  let body = options.body;
  if (Object.hasOwn(options, 'json')) {
    if (Object.hasOwn(options, 'body')) throw new TypeError('Select body or json');
    body = JSON.stringify(options.json);
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) headers['content-type'] = ['application/json'];
  }
  const bytes = body == null ? undefined : Buffer.from(body);
  if (bytes?.length > 256 * 1024) throw new GatewayError('limit_exceeded', 'Request body too large');
  const reply = await post('/v1/request', { connection, method, url, headers, body_base64: bytes?.toString('base64'), auth_placeholder: options.auth_placeholder });
  const result = Buffer.from(reply.body_base64, 'base64');
  const receipt = reply.receipt !== null && typeof reply.receipt === 'object' ? reply.receipt : undefined;
  return { status: reply.status, headers: reply.headers, body: result, exchange_id: reply.exchange_id, receipt,
    json: () => JSON.parse(result.toString('utf8')) };
}

export async function record_receipt(exchange_id, provider_ref) {
  if (typeof provider_ref !== 'string' || !provider_ref || Buffer.byteLength(provider_ref) > 512) {
    throw new TypeError('Invalid provider reference');
  }
  await post('/v1/record_receipt', { exchange_id, provider_ref });
}

async function confirm(exchangeId, providerRef) {
  // Confirmation is idempotent for one reference, so a lost reply is retried.
  for (const delay of [500, 1000, 2000, undefined]) {
    try {
      return await record_receipt(exchangeId, providerRef);
    } catch (error) {
      if (!(error instanceof GatewayError) || error.code !== 'transport' || delay === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function affectedRows(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value)) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : value;
}

/**
 * Sends a keyed step's one write, confirms its receipt, and returns it. With a
 * provider reference already recorded on `operation`, sends nothing and
 * returns `{ provider_ref, replayed: true }`. See runbook-http.d.mts.
 */
export async function keyedWrite(operation, connection, method, url, options = {}, { providerRef } = {}) {
  if (operation === null || typeof operation !== 'object' || !operation.reference) {
    throw new ReceiptError("A keyed write needs the step's operation: set idempotency_key on the step");
  }
  if (operation.provider_ref !== undefined) return { provider_ref: operation.provider_ref, replayed: true };
  const response = await request(connection, method, url, options);
  if (!response.exchange_id) {
    throw new ReceiptError(`The gateway did not admit this call as a keyed write (HTTP ${response.status})`, response);
  }
  let reference;
  let affected;
  if (response.receipt !== undefined) {
    reference = response.receipt.provider_ref;
    if (typeof reference !== 'string') {
      throw new ReceiptError(`The response (HTTP ${response.status}) does not match the request policy's receipt rule; ` +
        "the write's outcome is unknown", response);
    }
    if (response.receipt.confirmed !== true) await confirm(response.exchange_id, reference);
    affected = affectedRows(response.receipt.affected_rows);
  } else if (providerRef === undefined) {
    throw new ReceiptError('The request policy declares no receipt rule for this route: pass providerRef', response);
  } else if (response.status < 200 || response.status >= 300) {
    throw new ReceiptError(`The provider answered HTTP ${response.status}; the write's outcome is unknown`, response);
  } else {
    reference = await providerRef(response);
    await confirm(response.exchange_id, reference);
  }
  const rows = affected === undefined ? '' : `, ${affected} affected row${affected === 1 ? '' : 's'}`;
  process.stderr.write(`runbook: receipt recorded for ${connection}: ${reference}${rows}\n`);
  return { provider_ref: reference, ...(affected !== undefined && { affected_rows: affected }), replayed: false, response };
}

export async function credentialPlaceholder(connection) {
  return (await post('/v1/credential_placeholder', { connection })).placeholder;
}

async function readSource(action) {
  const chunks = [];
  let continuation;
  let size = 0;
  do {
    const page = await post('/v1/source_execution', { action, continuation });
    const bytes = Buffer.from(page.data_base64, 'base64');
    size += bytes.length;
    if (chunks.length >= 16 || size > 4 * 1024 * 1024 || bytes.length > 256 * 1024 ||
        bytes.toString('base64') !== page.data_base64) {
      throw new GatewayError('limit_exceeded', 'Source execution response limit exceeded');
    }
    chunks.push(bytes);
    continuation = page.continuation;
  } while (continuation !== undefined);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function sourceExecution() {
  return readSource('detail');
}

export function sourceExecutionReport() {
  return readSource('report');
}
