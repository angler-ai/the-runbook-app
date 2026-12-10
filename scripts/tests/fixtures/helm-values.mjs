export const image = (name) => `ghcr.io/angler-ai/${name}@sha256:${'a'.repeat(64)}`;
export const core = {
  global: { images: { core: image('runbook') } },
  core: { origin: 'https://runbook.example.test', database: { url: { name: 'pg-core', key: 'url' } }, keysSecret: 'core-keys' },
  network: {
    dns: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }],
    database: [{ ipBlock: { cidr: '192.0.2.1/32' } }],
  },
};
const typed = (prefix, n) => `${prefix}_${String(n).padStart(26, '0')}`;
export const native = structuredClone(core);
Object.assign(native.global.images, { runner: image('runbook-runner'), sandbox: image('runbook-sandbox') });
Object.assign(native.network, {
  apiServer: [{ ipBlock: { cidr: '192.0.2.10/32' } }], coreOrigin: [{ ipBlock: { cidr: '192.0.2.20/32' } }],
  clusterCIDRs: ['10.244.0.0/16', '10.96.0.0/12'],
});
native.runner = {
  enabled: true,
  enrollment: {
    installId: typed('ri', 1), orgId: typed('org', 1),
    native: { runnerId: typed('rn', 1), groupId: typed('rg', 1), capacity: 1 },
    anthropic: { runnerId: typed('rn', 2), groupId: typed('rg', 2), capacity: 2 },
  },
  database: {
    migrationUrl: { name: 'runner-owner', key: 'url' },
    apiUrl: { name: 'runner-api-db', key: 'url' },
    schedulerUrl: { name: 'runner-api-db', key: 'scheduler' },
    vaultUrl: { name: 'runner-vault-db', key: 'url' },
    rolePrefix: 'pilot', coreName: 'runbook', name: 'runner', apiLogin: 'api_login', vaultLogin: 'vault_login',
    coreConnections: 30, connectionLimits: { api: 20, vault: 10, bootstrap: 3 },
  },
  processSecrets: Object.fromEntries(['api', 'worker', 'sandbox-ctl', 'vault', 'gateway', 'anthropic', 'anthropic-sandbox'].map((role) => [role, `process-${role}`])),
  vault: { kek: { name: 'vault-kek', key: 'kek.json' } },
  sandbox: { namespace: 'isolated', runtimeClass: 'runsc-isolated' },
};
