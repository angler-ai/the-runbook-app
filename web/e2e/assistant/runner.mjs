// Same runner composition as runner/packages/gateway/test/core-interop.test.ts.
// Replace only the provider fetch. The SDK, gateway, vault, public API and
// ledger run their production handlers on an owned runner database.
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { sealSecret } from '../../../runner/packages/shared/src/seal-client.ts';
import { createJsonServer } from '../../../runner/packages/shared/src/http.ts';
import { createLogger } from '../../../runner/packages/shared/src/log.ts';
import { createApiServer } from '../../../runner/packages/api/src/server.ts';
import { AssertionVerifier } from '../../../runner/packages/api/src/auth.ts';
import { assistantLedger } from '../../../runner/packages/api/src/ledger/assistant.ts';
import { assistantRequest } from '../../../runner/packages/api/src/resources/assistant.ts';
import { publicResources } from '../../../runner/packages/api/src/resources/public.ts';
import {
  startHarness,
  insertCredential,
  TOKENS,
} from '../../../runner/packages/vault/test/helpers.ts';
import { MaterialStore } from '../../../runner/packages/gateway/src/material.ts';
import { createGatewayServer } from '../../../runner/packages/gateway/src/server.ts';
import { assistantRoute } from '../../../runner/packages/gateway/src/model/assistant.ts';
import { providerModel } from '../../../runner/packages/gateway/src/model/providers.ts';
import { fixtureStream } from '../../../runner/packages/evals/src/assistant-fixture.ts';

const [seed] = await once(process, 'message');
const { coreUrl, orgId, installId, group, port } = seed;
const model = 'claude-opus-5-6';
const servers = [];
async function listen(server, bind = 0) {
  servers.push(server);
  server.listen(bind, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
let summaries = 0;
function script(request) {
  const messages = request.messages;
  // A summary is one call without tools. Number each reply so the test can
  // tell a saved summary from a new one.
  if (messages[0].content[0]?.text?.startsWith('Summarize '))
    return { delta: 'Summary ' + ++summaries + ' is ready. **One approval** is waiting.' };
  const index = messages.findLastIndex((m) => m.role === 'user' && m.content[0]?.type === 'text');
  // Anthropic can combine adjacent user messages after an interruption.
  const text = messages[index].content.findLast(
    (part) =>
      part.type === 'text' && /^(Wait |What |Change |Show approval|Continue )/.test(part.text),
  ).text;
  const turn = messages.slice(index + 1).some((m) => m.role === 'assistant');
  const tool = (toolName, input) => ({
    toolCallId: randomUUID(),
    toolName,
    input: JSON.stringify(input),
  });
  if (text.startsWith('Change')) {
    if (!turn)
      return tool('use_tool', {
        name: 'save_runbook_draft',
        input: {
          project: seed.project,
          runbook: seed.rb,
          expected_revision: 1,
          source: seed.source,
        },
      });
    if (!JSON.stringify(messages.slice(index + 1)).includes('administrator'))
      return { delta: 'The review is complete.' };
    return { delta: 'The draft was not changed. Ask a project administrator for the editor role.' };
  }
  if (text.startsWith('Show approval') && !turn)
    return tool('show_approval', { approval: 'step', execution_id: seed.execution, id: seed.step });
  return {
    delta: text.startsWith('Wait') ? 'Reviewing the deployment.' : 'Ready to review the release.',
  };
}
let resume;
function provider(profile, fields, wrap, dispatch) {
  return providerModel(
    profile,
    fields,
    () =>
      wrap(async (_url, init) => {
        dispatch();
        const request = JSON.parse(init.body);
        const part = script(request);
        const payload = fixtureStream(model, part, request);
        const encoder = new TextEncoder();
        // Hold back message_delta (usage and end-of-turn) until the test has
        // observed text in Chromium. No timing assumptions about the gateway.
        const pause =
          part.delta === 'Reviewing the deployment.' ||
          request.messages.at(-1).content[0].text === 'What is next?';
        const body = new ReadableStream({
          async start(controller) {
            const cut = payload.lastIndexOf('event: message_delta');
            controller.enqueue(encoder.encode(payload.slice(0, cut)));
            if (pause)
              await new Promise((resolve) => {
                resume = resolve;
                init.signal?.addEventListener('abort', resolve, { once: true });
              });
            if (!init.signal?.aborted) {
              controller.enqueue(encoder.encode(payload.slice(cut)));
              controller.close();
            }
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }),
    dispatch,
  );
}
const store = new MaterialStore();
let h;
const log = createLogger('gateway');
async function start() {
  const config = {
    orgId,
    urls: {},
    outboundTokens: { api: 'ledger', gateway: 'assistant', vault: TOKENS.api },
  };
  const gateway = await listen(
    createGatewayServer(
      { log, inboundTokens: { api: 'assistant', worker: 'worker', vault: TOKENS.gateway } },
      store,
      [assistantRoute(config, store, provider)],
    ),
  );
  const assertion = { coreUrl, installId };
  h = await startHarness({
    orgId,
    clock: {
      get now() {
        return Date.now();
      },
    },
    assertion: {
      ...assertion,
      fetch: async (url) => {
        const { keys } = await (await fetch(url)).json();
        return Response.json({ keys: [...keys, h.publicKey] });
      },
    },
    gateway: { baseUrl: gateway, token: TOKENS.gateway },
    core: { baseUrl: coreUrl, releaseToken: seed.releaseToken },
  });
  const ledger = h.db.pool('scheduler');
  config.urls.api = await listen(
    createJsonServer({
      log,
      inboundTokens: { gateway: 'ledger' },
      routes: assistantLedger(ledger, orgId, () => {}),
    }),
  );
  config.urls.vault = h.url;
  config.urls.gateway = gateway;
  const db = h.db.pool('api');
  const resources = publicResources(db, config, async () => {});
  await listen(
    createApiServer(new AssertionVerifier({ db, orgId, ...assertion }), (req) =>
      req.target.startsWith('/runner/v1/assistant/')
        ? assistantRequest(ledger, config, req)
        : resources(req),
    ),
    port,
  );
  const endpoint = 'https://model.invalid';
  const key = await insertCredential(h, {
    type: 'model-provider',
    config: { provider: 'anthropic', endpoint },
  });
  const admin = h.db.admin();
  await admin.query('UPDATE credentials SET org_id=$1 WHERE id=$2', [orgId, key.id]);
  const blob = await sealSecret((await h.call('GET', '/internal/ingest-key')).json, {
    orgId,
    credentialId: key.id,
    field: 'api_key',
    expectedVersion: 0,
    bindingHash: key.hash,
    value: 'fake-assistant-secret-123456789',
    now: h.clock.now,
  });
  const sealed = await h.call('POST', '/internal/seal', { blob }, TOKENS.api, {
    iss: coreUrl,
    aud: 'runner:' + installId,
    org_id: orgId,
  });
  if (sealed.status !== 200) throw Error('Sealing fixture failed: ' + sealed.status);
  await admin.query(
    "INSERT INTO groups(group_id,name,all_projects) VALUES ($1,'Operations',true)",
    [group],
  );
  await admin.query(
    "INSERT INTO runners(runner_id,group_id,name) VALUES ('rn_browser',$1,'browser')",
    [group],
  );
  await admin.query(`UPDATE credentials SET delivery='["model"]'`);
  await admin.query(
    `INSERT INTO providers(id,name,type,auth,credential_id,endpoint,sharing,models)
      VALUES ('main','main','anthropic','stored',$1,$2,'{"projects":"all"}',
      '[{"id":"claude-opus-5-6","input_usd_per_million":1,"output_usd_per_million":3}]')`,
    [key.id, endpoint],
  );
  await admin.query(
    `INSERT INTO profiles(id,name,provider_id,model,options,sharing)
    VALUES ('fast','Operations','main',$1,'{"effort":"low"}','{"projects":"all"}')`,
    [model],
  );
}
try {
  await start();
  process.on('message', () => resume?.());
  process.send('ready');
  if (process.connected) await once(process, 'disconnect');
} finally {
  resume?.();
  store.clear();
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        }),
    ),
  );
  await h?.close();
}
