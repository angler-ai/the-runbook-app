import { request as httpRequest } from 'node:http';

export class GatewayError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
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
  return { status: reply.status, headers: reply.headers, body: result, exchange_id: reply.exchange_id,
    json: () => JSON.parse(result.toString('utf8')) };
}

export async function record_receipt(exchange_id, provider_ref) {
  if (typeof provider_ref !== 'string' || !provider_ref || Buffer.byteLength(provider_ref) > 512) {
    throw new TypeError('Invalid provider reference');
  }
  await post('/v1/record_receipt', { exchange_id, provider_ref });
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
