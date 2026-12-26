import { rejectInvalidCatalogWrite } from './catalog.ts';
import { expect, test, type Page } from '@playwright/test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { oauthAuthorizationUrl } from '../../../runner/packages/shared/src/oauth-binding.ts';
import {
  credentialBindingHash,
  destinationBinding,
} from '../../src/features/runner/destination-binding.ts';
import { lengthPrefixed } from '../../src/features/runner/encoding.ts';
import * as fixture from './fixtures.ts';

const shots =
  process.env.RUNNER_UI_SHOTS ??
  fileURLToPath(new URL('../../../../.reviews/v011-runner-prd/ui-shots', import.meta.url));
const local = 'http://127.0.0.1:5186';
const runnerRoot = `/runner/${fixture.group}`;
const provider = 'https://oauth.example.test';
const credentialId = 'notion-fixture';
const connectionId = 'notion-connection';

async function mockRunner(page: Page, kind = 'native') {
  const policy = structuredClone(fixture.policy);
  const keys = generateKeyPairSync('ed25519');
  const identity = keys.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64url');
  const signature = (fields: string[]) =>
    sign(null, lengthPrefixed(fields), keys.privateKey).toString('base64url');
  const connections = structuredClone(fixture.existingConnections);
  let credential: Record<string, unknown> | undefined;
  let confirmed: Record<string, unknown> | undefined;
  let connects = 0;
  let credentialShareAttempts = 0;
  let connectionShareAttempts = 0;
  let resultChecks = 0;
  let notionDiscovery: typeof fixture.warehouseDiscovery | undefined;
  const pinned = { ...fixture.pinnedSnapshots };
  const agent = structuredClone(fixture.agent);
  const groups = 'all' as const;
  const type = 'mcp-oauth';
  const account = 'Northstar Operations';
  const selected = () => connections.find((item) => item.id === connectionId)!;
  await page.route(`${provider}/**`, async (route) => {
    expect(new URL(route.request().url()).pathname).toBe('/authorize');
    await route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><meta charset="utf-8"><title>Mock Notion</title><h1>Authorize workspace access</h1><a href="${local}/settings/organization/runner?tab=credentials#oauth-result=${credentialId}.confirm-account">Allow access</a>`,
    });
  });
  await page.route('**/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const json = (body: unknown) => route.fulfill({ json: body });
    const list = (items: unknown[]) => json({ items });
    const data = () => route.request().postDataJSON() as Record<string, unknown>;
    const proxy = url.pathname.split('/proxy/runner/v1')[1];
    if (proxy === undefined) {
      switch (url.pathname) {
        case '/v1/meta':
          return json({ edition: 'self_hosted', version: '0.1.1', schema: {}, capabilities: {} });
        case '/v1/me':
          return json(fixture.fixtureMe);
        case '/v1/orgs':
          return list([{ id: fixture.org, name: 'Northstar', slug: 'northstar' }]);
        case `/v1/orgs/${fixture.org}/runner`:
          return json({
            ...fixture.fixtureStatus,
            groups: fixture.fixtureStatus.groups.map((group) => ({ ...group, kind })),
            vault_identity_key: identity,
          });
        case `/v1/orgs/${fixture.org}/projects`:
          return list([fixture.fixtureProject]);
        default:
          return list([]);
      }
    }
    const rejection = rejectInvalidCatalogWrite(route, proxy);
    if (rejection) return rejection;
    switch (proxy) {
      case '/credentials':
        if (method === 'POST') {
          const input = data() as {
            config: Record<string, unknown>;
            name: string;
            label: string;
            sharing: { projects: string };
          };
          const binding = await credentialBindingHash({ type, groups, config: input.config });
          credential = {
            ...input,
            id: credentialId,
            groups,
            type,
            status: 'needs_connect',
            delivery: ['mcp'],
            secret_meta: {},
            creation_receipt: signature([
              'runbook-runner/credential-create/v1',
              fixture.org,
              fixture.install,
              credentialId,
              input.name,
              binding,
              input.label,
              JSON.stringify(input.sharing.projects),
            ]),
          };
          return json(credential);
        }
        return list([fixture.credentialRow, ...(credential ? [credential] : [])]);
      case `/credentials/${credentialId}`:
        if (method === 'PATCH') {
          if (++credentialShareAttempts === 1)
            return route.fulfill({
              status: 503,
              json: { error: { message: 'Fixture: credential sharing temporarily unavailable.' } },
            });
          credential = { ...credential, ...data() };
        }
        return json(credential);
      case `/credentials/${credentialId}/oauth-discover`: {
        const config = {
          ...(credential!.config as object),
          resource: 'https://mcp.notion.com/mcp',
          issuer: provider,
          iss_supported: false,
          authorization_endpoint: `${provider}/authorize`,
          token_endpoint: `${provider}/token`,
          registration_endpoint: `${provider}/register`,
          redirect_uri: `${provider}/callback`,
          token_endpoint_auth_method: 'none',
        };
        const candidate = { config, groups, confirmed: false };
        credential = { ...credential, oauth_status: { discovery_candidate: candidate } };
        return json(candidate);
      }
      case `/credentials/${credentialId}/oauth-confirm`: {
        if (data().confirm_account) {
          expect(data().confirm_account).toBe('p'.repeat(43));
          credential = {
            ...credential,
            status: 'active',
            oauth_status: { connected_account: account },
          };
          return json({ connected: true, test: { ok: true } });
        }
        const candidate = (
          credential!.oauth_status as { discovery_candidate: { config: Record<string, unknown> } }
        ).discovery_candidate;
        expect(data().binding_hash).toBe(
          await credentialBindingHash({ type, groups, config: candidate.config }),
        );
        const config = { ...candidate.config, client_id: 'notion-test-client' };
        credential = { ...credential, config, oauth_status: {} };
        confirmed = config;
        return json({ config, groups, confirmed: true });
      }
      case `/credentials/${credentialId}/connect`: {
        connects++;
        const binding = await credentialBindingHash({ type, groups, config: confirmed! });
        expect(data().binding_hash).toBe(binding);
        const authorization_url = oauthAuthorizationUrl(
          destinationBinding({ type, groups, config: confirmed! }),
          's'.repeat(43),
          'c'.repeat(43),
        );
        const expires_at_ms = Date.now() + 120_000;
        const nonce_hash = 'fixture-nonce';
        const session_hash = 'fixture-session';
        const request_id = 'fixture-request';
        const pending = 'p'.repeat(43);
        credential = {
          ...credential,
          oauth_status: {
            pending_account: account,
            account_changed: false,
            account_confirmation: pending,
            account_confirmation_expires_at_ms: expires_at_ms,
            account_confirmation_signature: signature([
              'runbook-runner/oauth-account/v1',
              fixture.org,
              fixture.install,
              credentialId,
              binding,
              pending,
              account,
              'false',
              String(expires_at_ms),
            ]),
          },
        };
        return json({
          authorization_url,
          expires_at_ms,
          nonce_hash,
          session_hash,
          request_id,
          identity_signature: signature([
            'runbook-runner/oauth-start/v1',
            fixture.org,
            fixture.install,
            credentialId,
            binding,
            authorization_url,
            nonce_hash,
            session_hash,
            request_id,
            String(expires_at_ms),
            '',
          ]),
        });
      }
      case '/mcp-servers':
        if (method === 'POST') {
          connections.push({ ...data(), id: connectionId } as ConnectionFromFixture);
          return json(selected());
        }
        return list(connections);
      case `/mcp-servers/${connectionId}`:
        if (method === 'PATCH') {
          expect(++connectionShareAttempts).toBe(1);
          Object.assign(selected(), data());
        }
        return json(selected());
      case `/mcp-servers/${connectionId}/discover`:
        expect(connects).toBe(1);
        expect(credential?.status).toBe('active');
        notionDiscovery = { snapshot_id: 'notion_pin', hash: 'fixture-hash', tools: fixture.tools };
        return json(notionDiscovery);
      case `/mcp-servers/${connectionId}/pin`: {
        expect(data()).toEqual({
          snapshot_id: 'notion_pin',
          tool_labels: { search: 'read' },
          never_allowed: ['update_page'],
        });
        const { tool_labels, never_allowed } = data();
        Object.assign(selected(), {
          tool_labels,
          never_allowed,
          pinned_snapshot_id: 'notion_pin',
          pinned_tool_count: fixture.tools.length,
        });
        pinned[connectionId] = notionDiscovery!;
        return json(selected());
      }
      case `/mcp-servers/${connectionId}/tools`:
        return json({ snapshot: pinned[connectionId] ?? null });
      case `/mcp-servers/${connectionId}/drift`:
        return json({
          latest: notionDiscovery ?? null,
          changes: {
            added:
              notionDiscovery && !pinned[connectionId] ? fixture.tools.map(({ name }) => name) : [],
            changed: [],
            removed: [],
          },
        });
      case '/mcp-servers/warehouse':
        return json(connections.find(({ id }) => id === 'warehouse'));
      case '/mcp-servers/warehouse/tools':
        return json({ snapshot: pinned.warehouse });
      case '/mcp-servers/warehouse/drift':
        return json({ latest: fixture.warehouseDiscovery, changes: fixture.warehouseChanges });
      case `/projects/${fixture.project.id}/mcp-tools`:
        return list(
          connections
            .filter(
              (connection) =>
                connection.sharing.projects === 'all' ||
                (Array.isArray(connection.sharing.projects) &&
                  connection.sharing.projects.includes(fixture.project.id)),
            )
            .map(({ id, name, pinned_snapshot_id, never_allowed, tool_labels }) => ({
              id,
              name,
              pinned_snapshot_id,
              tools:
                pinned[id]?.tools
                  .filter((tool) => !never_allowed?.includes(tool.name))
                  .map((tool) => ({
                    name: tool.name,
                    label: tool_labels?.[tool.name] ?? 'destructive',
                  })) ?? [],
            })),
        );
      case '/environments':
        return list([fixture.environment]);
      case `/environments/${fixture.environment.id}`:
        return json(fixture.environment);
      case '/environment-registries':
        return list(['registry.example.test']);
      case '/budgets':
        return json({ items: fixture.budgetRows, time_zone: policy.time_zone });
      case '/providers':
        return list([fixture.provider]);
      case '/profiles':
        return list([fixture.profile]);
      case '/policy':
        if (method === 'PUT') Object.assign(policy, data());
        return json(policy);
      case '/audit':
        return json(fixture.audit);
      case '/proposals':
        return list(fixture.proposals);
      case '/groups':
        return list([
          {
            group_id: fixture.group,
            name: 'Primary',
            concurrency: 12,
            sandbox: { backend: 'kubernetes' },
            busy_ms: 7020,
            idle_ms: 2980,
            idle_stops: 4,
          },
        ]);
      case '/setup-progress':
        return list([
          {
            project_id: fixture.project.id,
            group_id: fixture.group,
            agent_id: agent.id,
            archived: false,
            has_tool: agent.config.mcp.some(({ server_id }) => server_id === connectionId),
            execution_id: resultChecks > 1 ? 'exe_sample' : null,
          },
        ]);
      case '/usage':
        return list([
          { kind: 'model', resource_id: fixture.agent.id, cost_usd: '17.50' },
          { kind: 'compute', resource_id: fixture.agent.id, cost_usd: '11.04' },
        ]);
      case `/projects/${fixture.project.id}/agents`:
        return list([agent]);
      case `/projects/${fixture.project.id}/agents/${fixture.agent.id}`:
        if (method === 'PATCH') {
          const { name, status, group_id, description, ...config } = data();
          Object.assign(agent, { name, status, group_id, description });
          Object.assign(agent.config, config);
        }
        return json(agent);
      case `/projects/${fixture.project.id}/agents/${fixture.agent.id}/tool-calls`:
        return list(
          ++resultChecks === 1
            ? []
            : [
                {
                  server_id: connectionId,
                  tool: 'search',
                  step_run_id: 'step_sample',
                  created_at: new Date().toISOString(),
                },
              ],
        );
      case `/projects/${fixture.project.id}/agents/${fixture.agent.id}/activity`:
        return json({
          busy_ms: 0,
          idle_ms: 0,
          recent:
            resultChecks > 1
              ? [{ execution_id: 'exe_sample', step_run_id: 'step_sample', status: 'succeeded' }]
              : [],
        });
      default:
        return route.fulfill({
          json: { error: { message: 'Unsupported mock runner route' } },
          status: 404,
        });
    }
  });
  return { selected, credential: () => credential, agent };
}
type ConnectionFromFixture = (typeof fixture.existingConnections)[number];

test('agent access and limits survive independent policy saves', async ({ page }) => {
  await mockRunner(page, 'anthropic');
  await page.addInitScript(() => localStorage.setItem('runbook.session.kind.v1', 'cookie'));
  await page.goto(`${runnerRoot}/policy`);
  const tools = page.getByRole('checkbox', { name: /Web search and fetch/ });
  const cap = page.getByLabel('Operations monthly cap');
  await expect(tools).not.toBeChecked();
  await expect(cap).toHaveValue('400');
  await tools.check();
  await page.getByRole('button', { name: 'Save agent access' }).click();
  await expect(page.getByText('Agent access saved.')).toBeVisible();
  await page.reload();
  await expect(tools).toBeChecked();
  await expect(cap).toHaveValue('400');
  await cap.fill('350');
  await page.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByText('Limits saved.')).toBeVisible();
  await page.reload();
  await expect(cap).toHaveValue('350');
  await expect(tools).toBeChecked();
});

test('walks Runner and completes signed OAuth, pinning and project sharing', async ({
  page,
}, info) => {
  const mock = await mockRunner(page);
  const theme = info.project.name.endsWith('-dark') ? 'dark' : 'light';
  await page.addInitScript((preference) => {
    localStorage.setItem('rb.theme', preference);
    localStorage.setItem('runbook.session.kind.v1', 'cookie');
  }, theme);
  const shot = async (name: string) => {
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
      .toBeLessThanOrEqual(0);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.screenshot({
      path: `${shots}/${info.project.name}/${name}.png`,
      fullPage: true,
      animations: 'disabled',
    });
  };

  await page.goto(runnerRoot);
  await expect(page).toHaveURL(`${runnerRoot}/overview?project=${fixture.project.slug}`);
  await expect(page.getByText('$28.54')).toBeVisible();
  await expect(page.getByText('2 queued')).toBeVisible();
  await shot('overview');

  if (info.project.name.startsWith('phone'))
    await page.getByRole('button', { name: 'Open navigation menu' }).click();
  await page
    .getByRole('navigation', { name: 'Runner pages' })
    .getByRole('link', { name: 'Connections', exact: true })
    .click();
  await expect(page).toHaveURL(`${runnerRoot}/connections?project=${fixture.project.slug}`);
  await expect(page.getByRole('link', { name: 'Warehouse catalog' })).toBeVisible();
  await expect(page.getByText('No sign-in needed')).toHaveCount(2);
  await shot('connections');
  await page.goto(`${runnerRoot}/connections/warehouse?tab=tools`);
  await expect(page.getByRole('table', { name: 'Pinned tools' })).toBeVisible();
  await page.getByText('Changed', { exact: true }).click();
  await expect(page.getByText('Input schema changed')).toBeVisible();
  await shot('connection-drift');
  await page.goto(`${runnerRoot}/connections`);
  await page.getByRole('link', { name: 'Connect a system' }).click();
  await expect(page.getByRole('heading', { name: 'Choose a system' })).toBeVisible();
  await shot('connect-preset');
  if (info.project.name.startsWith('desktop')) {
    const notion = page.getByRole('radio', { name: /Notion/ });
    await notion.focus();
    await notion.press('ArrowRight');
    const meta = page.getByRole('radio', { name: /Meta Ads/ });
    await expect(meta).toBeFocused();
    await meta.press('ArrowRight');
    await expect(page.getByRole('radio', { name: /GitHub/ })).toBeFocused();
    await notion.check();
  }
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Continue to discovery' }).click();
  await page.getByRole('button', { name: 'Discover OAuth endpoints' }).click();
  await expect(page.getByRole('button', { name: 'Confirm endpoints' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Confirm endpoints' })).toBeVisible();
  await shot('connect-endpoints');
  await page.getByRole('button', { name: 'Confirm endpoints' }).click();
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Authorize workspace access' })).toBeVisible();
  await page.getByRole('link', { name: 'Allow access' }).click();
  await expect(page).toHaveURL(
    ({ pathname }) => pathname === `${runnerRoot}/connections/${connectionId}`,
  );
  await expect(page.getByText(/Provider account Northstar Operations/)).toBeVisible();
  await page.getByRole('button', { name: 'Confirm account and connect' }).click();
  await page.getByRole('button', { name: 'Review tools' }).click();
  await page.getByRole('button', { name: 'Discover tools' }).click();
  await expect(page.getByRole('heading', { name: 'Changes since pin' })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Review discovered tools' }).click();
  await page.getByLabel('Classification for search').selectOption('read');
  await page.getByRole('checkbox', { name: 'Allow search', exact: true }).check();
  await page.getByRole('button', { name: 'Block all writes' }).click();
  await shot('connect-review-tools');
  await page.getByRole('button', { name: 'Review and pin' }).click();
  await shot('connect-pin-confirm');
  await page.getByRole('button', { name: 'Pin 1 allowed tool · keep 1 blocked' }).click();
  await expect(page.getByRole('tab', { name: 'Sharing' })).toHaveAttribute('data-state', 'active');
  await page.getByLabel('Project access').selectOption('selected');
  await page.getByRole('checkbox', { name: 'Operations' }).check();
  await page.getByRole('button', { name: 'Save project access' }).click();
  await expect(
    page.getByText('Connection access was saved. The linked credential could not be shared.'),
  ).toBeVisible();
  await shot('connect-share-retry');
  await page.getByRole('button', { name: 'Retry credential sharing' }).click();
  await expect(page.getByText('Project access saved.')).toBeVisible();
  expect(mock.selected()).toMatchObject({
    sharing: { projects: [fixture.project.id] },
    pinned_snapshot_id: 'notion_pin',
    never_allowed: ['update_page'],
    tool_labels: { search: 'read' },
  });
  expect(mock.credential()).toMatchObject({ sharing: { projects: [fixture.project.id] } });
  await expect(page.getByRole('link', { name: 'Choose an agent in Operations' })).toBeVisible();
  await shot('connect-sharing');
  await page.getByRole('link', { name: 'Choose an agent in Operations' }).click();
  await expect(
    page.getByRole('heading', { name: 'Grant Notion tools in Operations' }),
  ).toBeVisible();
  await page.getByRole('link', { name: fixture.agent.name, exact: true }).click();
  const search = page.getByRole('checkbox', { name: 'search Read', exact: true });
  await expect(page).toHaveURL(
    ({ hash, searchParams }) =>
      hash === '#agent-tools' && searchParams.get('connection') === connectionId,
  );
  const picker = page.getByRole('heading', { name: 'Connections and tools' });
  await expect(picker).toBeInViewport();
  await expect
    .poll(() =>
      picker.evaluate(
        (heading) =>
          heading.getBoundingClientRect().top >=
          document.querySelector('[data-slot=app-shell-topbar]')!.getBoundingClientRect().bottom,
      ),
    )
    .toBe(true);
  await expect(search).toBeVisible();
  const tools = page.locator('#agent-tools');
  await expect(tools).toContainText('Notion');
  await expect(tools.getByRole('checkbox', { name: 'Notion', exact: true })).toHaveCount(0);
  await expect(tools).not.toContainText('Warehouse catalog');
  await expect(search).not.toBeChecked();
  await search.check();
  const grant = page.getByRole('checkbox', { name: /^Notion · MCP/ });
  await grant.check();
  await page.getByRole('button', { name: 'Save configuration' }).click();
  await expect(
    page.getByText(`Agent ${fixture.agent.name} can now use Notion search.`),
  ).toBeVisible();
  expect(mock.agent.config).toMatchObject({
    mcp: expect.arrayContaining([{ server_id: connectionId, tool: 'search' }]),
    credentials: expect.arrayContaining([{ credential_id: credentialId, delivery: 'mcp' }]),
  });
  await expect(page.getByText('Waiting for a tool call.')).toBeVisible();
  await page.getByRole('button', { name: 'Check latest result' }).click();
  await expect(page.getByText('Notion search succeeded.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'View test run' })).toHaveAttribute(
    'href',
    '/x/exe_sample?view=steps&step=step_sample',
  );
  await page.reload();
  await expect(
    page.getByText(`Agent ${fixture.agent.name} can now use Notion search.`),
  ).toBeVisible();
  await expect(page.getByText('Notion search succeeded.')).toBeVisible();
  await shot('connect-agent-ready');
  await page.getByRole('link', { name: 'View setup checklist' }).click();
  await expect(page).toHaveURL(({ pathname }) => pathname === `${runnerRoot}/overview`);
  const setupComplete = page.getByRole('button', { name: 'Setup complete' });
  const checklist = page.getByRole('heading', { name: 'Setup checklist' });
  await expect(setupComplete).toBeVisible();
  await expect(setupComplete).toHaveAttribute('aria-expanded', 'false');
  await expect(checklist).toBeHidden();
  await shot('overview-complete');
  await setupComplete.click();
  await expect(setupComplete).toHaveAttribute('aria-expanded', 'true');
  await expect(checklist).toBeVisible();
  const task = page.getByRole('listitem').filter({ hasText: 'An agent can use a shared tool' });
  await expect(task.getByText('Done', { exact: true })).toBeAttached();
  await expect(page.getByRole('link', { name: 'A first step ran' })).toHaveAttribute(
    'href',
    '/x/exe_sample',
  );
  await shot('overview-checklist');

  const pages = [
    ['models', '/models', 'Model providers'],
    ['environments', '/environments', 'Allowed image registries'],
    ['environment', `/environments/${fixture.environment.id}`, 'Environment budgets'],
    ['budgets', '/budgets', 'Budgets'],
    ['policy', '/policy', 'Organization budgets'],
    ['agents', '/agents', 'Agents'],
    [
      'agent-editor',
      `/agents/${fixture.project.slug}/${fixture.agent.id}?tab=configuration&connection=${connectionId}`,
      'Connections and tools',
    ],
    ['audit', '/audit', 'Audit'],
    ['proposals', '/proposals', 'Proposals'],
    ['credentials', '/credentials', 'Credentials'],
  ];
  for (const [name, path, heading] of pages) {
    await page.goto(`${runnerRoot}${path}`);
    await expect(page.getByRole('heading', { name: heading!, exact: true })).toBeVisible();
    if (name === 'agents') {
      await expect(page.getByRole('link', { name: fixture.agent.name })).toHaveAttribute(
        'href',
        `${runnerRoot}/agents/${fixture.project.slug}/${fixture.agent.id}?project=${fixture.project.slug}`,
      );
    }
    if (name === 'proposals') {
      await expect(page.getByRole('button', { name: 'All projects', pressed: true })).toBeVisible();
      await expect(page.getByRole('table', { name: 'Proposals' })).toContainText(
        'Change runner catalog',
      );
    }
    if (name === 'agent-editor') {
      await expect(page.getByRole('checkbox', { name: 'search Read', exact: true })).toBeChecked();
    }
    if (name === 'models') {
      await page.getByRole('button', { name: 'Add provider', exact: true }).click();
      await page.getByRole('button', { name: 'Add provider key' }).click();
      await expect(page.getByRole('dialog', { name: 'Add provider key' })).toBeVisible();
      await shot('provider-key');
      await page
        .getByRole('dialog', { name: 'Add provider key' })
        .getByRole('button', { name: 'Close' })
        .click();
      await page
        .getByRole('dialog', { name: 'Add model provider' })
        .getByRole('button', { name: 'Cancel' })
        .click();
    }
    if (name === 'budgets') {
      await page.getByText('26 blocked', { exact: true }).click();
      await expect(page.getByText('25 of 26 blocked steps')).toBeVisible();
      await expect(page.getByRole('link', { name: 'Check warehouse freshness' })).toHaveAttribute(
        'href',
        '/x/exe_sample?view=steps&step=step_sample',
      );
    }
    if (name === 'policy') {
      await page.getByLabel('Operations monthly cap').fill('');
      await page.getByRole('button', { name: 'Save limits' }).first().click();
      await expect(page.getByRole('dialog', { name: 'Review budget increases' })).toBeVisible();
      await shot('budget-cap-confirm');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByLabel('Operations monthly cap').fill('400');
      const dailyCap = page.getByLabel('Operations daily cap', { exact: true });
      await dailyCap.fill('-1');
      await page.getByRole('button', { name: 'Save limits' }).first().click();
      await expect(dailyCap).toBeFocused();
      await expect(dailyCap).toHaveAttribute('aria-invalid', 'true');
      await shot('budget-validation');
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Organization budgets' })).toBeVisible();
    }
    if (name === 'environments') {
      await page.getByLabel('Registry hostnames').fill('registry.new.test');
      await page.getByRole('button', { name: 'Save registries' }).click();
      await expect(page.getByRole('dialog', { name: 'Review registry access' })).toBeVisible();
      await shot('registry-confirm');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByLabel('Registry hostnames').fill('registry.example.test');
    }
    if (name === 'credentials') {
      await page.getByRole('button', { name: fixture.credentialRow.name }).click();
      await expect(page.getByLabel('Secret source')).toHaveValue('gcp-secret-manager');
    }
    await shot(name!);
  }
});
