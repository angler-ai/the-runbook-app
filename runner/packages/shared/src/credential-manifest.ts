import type { Delivery, Label } from './contracts/core.ts';
import { AWS_SERVICES } from './aws-services.ts';
import { CREDENTIAL_ENV } from './credential-source.ts';

export type CredentialType = 'api-key' | 'secret' | 'model-provider' | 'mcp-bearer' | 'mcp-oauth' | 'google-identity' | 'aws-keys';

export interface ConfigFieldSpec {
  name: string;
  label: string;
  kind: 'host-list' | 'header-name' | 'header-format' | 'url' | 'enum' | 'path' | 'object' | 'string-list';
  required: boolean;
  options?: readonly string[];
  help?: string;
}

export interface CredentialTypeManifest {
  type: CredentialType;
  title: string;
  description: string;
  configFields: readonly ConfigFieldSpec[];
  secretFields: readonly { name: string; label: string }[];
  /** Config fields that are part of the destination binding (with the allowed groups). */
  bindingFields: readonly string[];
  /** Fields written by the OAuth provider flow and never accepted by public seal. */
  providerManagedFields?: readonly string[];
  deliveries: readonly Delivery[];
  /** Present for types eligible to back a sandbox placeholder. */
  credential_env?: typeof CREDENTIAL_ENV;
  /**
   * How a placeholder for this type is used at the gateway: `header` sets the
   * declared header and ignores what the sandbox sent; `substitute` replaces
   * the placeholder wherever it appears in a request to a declared host.
   */
  placeholder?: 'header' | 'substitute';
  /**
   * The real value may be put into the sandbox environment instead of a
   * placeholder, when a project admin turns it on for an agent's binding
   * (`env_value` on the agent's credential entry). Off by default.
   */
  envValue?: true;
  /** Optional alternatives to entering the secret value. */
  secretSources?: readonly ['gcp-secret-manager'];
  /** The safest mode the type supports (design §7.6). */
  defaultDelivery: Delivery;
  /** Unlabeled credentials are destructive (design §6.5). */
  defaultLabel: Label;
  /** What "Test" does, in words for the UI. */
  test: string;
}

export const MODEL_PROVIDERS = ['anthropic', 'openai', 'google', 'vertex-gemini', 'azure-openai', 'openai-compatible'] as const;

const requestPolicyField: ConfigFieldSpec = { name: 'request_policy', label: 'HTTPS request policy', kind: 'object', required: false };

export const CREDENTIAL_TYPES: Record<CredentialType, CredentialTypeManifest> = {
  'google-identity': {
    type: 'google-identity',
    title: 'Google identity',
    description: 'A Google token minted from the vault’s attached identity and applied by the native gateway.',
    configFields: [
      { name: 'mode', label: 'Token mode', kind: 'enum', required: true, options: ['id_token', 'access_token'] },
      { name: 'service_account', label: 'Service account', kind: 'path', required: true },
      { name: 'audience', label: 'Audience', kind: 'path', required: false },
      { name: 'scopes', label: 'Scopes', kind: 'string-list', required: false },
      { name: 'hosts', label: 'HTTPS host', kind: 'host-list', required: false },
      { name: 'url', label: 'MCP URL', kind: 'url', required: false },
      { name: 'test', label: 'Read probe', kind: 'object', required: false },
      requestPolicyField,
    ],
    bindingFields: ['mode', 'service_account', 'audience', 'scopes', 'hosts', 'url', 'test', 'request_policy'],
    secretFields: [],
    deliveries: ['proxy', 'mcp'],
    defaultDelivery: 'proxy',
    defaultLabel: 'destructive',
    test: 'Sends the configured read probe or initializes the bound MCP server.',
  },
  'api-key': {
    type: 'api-key',
    title: 'API key',
    description: 'A key the gateway inserts into a reviewed header or JSON request field.',
    configFields: [
      { name: 'hosts', label: 'Hosts', kind: 'host-list', required: true, help: 'Host names only, e.g. api.datadoghq.com' },
      { name: 'header_name', label: 'Header', kind: 'header-name', required: false, help: 'e.g. Authorization or DD-API-KEY' },
      { name: 'header_format', label: 'Header value', kind: 'header-format', required: false, help: '{} is replaced by the key, e.g. Bearer {}' },
      { name: 'auth_placement', label: 'JSON authentication placement', kind: 'object', required: false },
      { name: 'test', label: 'Test request', kind: 'object', required: false, help: '{method: GET|HEAD, path}' },
      requestPolicyField,
    ],
    secretFields: [{ name: 'key', label: 'Key' }],
    bindingFields: ['hosts', 'header_name', 'header_format', 'auth_placement', 'test', 'secret_source', 'request_policy'],
    secretSources: ['gcp-secret-manager'],
    credential_env: CREDENTIAL_ENV,
    placeholder: 'header',
    deliveries: ['proxy'],
    defaultDelivery: 'proxy',
    defaultLabel: 'destructive',
    test: 'Sends the test request to the first host with the key set.',
  },
  secret: {
    type: 'secret',
    title: 'Secret',
    description: 'A single secret value, such as a token, password or connection string. The sandbox gets a placeholder, '
      + 'and the gateway swaps in the real value on requests to the declared hosts.',
    configFields: [
      { name: 'hosts', label: 'Hosts', kind: 'host-list', required: false,
        help: 'Optional. Leave empty to use the real value in a sandbox variable or file. An agent needs project admin approval.' },
      { name: 'test', label: 'Test request', kind: 'object', required: false,
        help: '{method: GET|HEAD, path}. A {} in the path is replaced by the value.' },
      { name: 'header_name', label: 'Authentication header', kind: 'header-name', required: false },
      { name: 'header_format', label: 'Authentication format', kind: 'header-format', required: false },
      requestPolicyField,
    ],
    secretFields: [{ name: 'value', label: 'Value' }],
    bindingFields: ['hosts', 'test', 'secret_source', 'header_name', 'header_format', 'request_policy'],
    secretSources: ['gcp-secret-manager'],
    credential_env: CREDENTIAL_ENV,
    placeholder: 'substitute',
    envValue: true,
    deliveries: ['proxy'],
    defaultDelivery: 'proxy',
    defaultLabel: 'destructive',
    test: 'Sends the test request to the first host. A {} in the path is replaced by the value; without one, Test only checks that the host answers.',
  },
  'aws-keys': {
    type: 'aws-keys',
    title: 'AWS keys',
    description: 'An IAM user access key for the AWS CLI, functions and curl. The keys stay in the vault, and the gateway signs each request.',
    configFields: [
      { name: 'regions', label: 'Regions', kind: 'string-list', required: true, help: 'e.g. us-east-1. Standard AWS regions only.' },
      { name: 'services', label: 'AWS services', kind: 'string-list', required: true, options: AWS_SERVICES.map(({ id }) => id),
        help: 'The gateway allows only these services, in these regions.' },
    ],
    secretFields: [{ name: 'keys', label: 'Access key ID and secret access key' }],
    bindingFields: ['regions', 'services'],
    deliveries: ['proxy'],
    defaultDelivery: 'proxy',
    defaultLabel: 'destructive',
    test: 'Asks AWS STS who the keys belong to (GetCallerIdentity).',
  },
  'model-provider': {
    type: 'model-provider',
    title: 'Model provider key',
    description: "A model provider's API key, added by the gateway's model endpoint.",
    configFields: [
      { name: 'provider', label: 'Provider', kind: 'enum', required: true, options: MODEL_PROVIDERS },
      { name: 'endpoint', label: 'Endpoint', kind: 'url', required: true },
      { name: 'models', label: 'Models', kind: 'string-list', required: false },
    ],
    secretFields: [{ name: 'api_key', label: 'API key' }],
    bindingFields: ['provider', 'endpoint', 'secret_source'],
    secretSources: ['gcp-secret-manager'],
    deliveries: ['model'],
    defaultDelivery: 'model',
    defaultLabel: 'read',
    test: "Lists the provider's models.",
  },
  'mcp-bearer': {
    type: 'mcp-bearer',
    title: 'MCP bearer token',
    description: 'A bearer token the gateway adds when it calls the MCP server.',
    configFields: [{ name: 'url', label: 'MCP server URL', kind: 'url', required: true }],
    secretFields: [{ name: 'token', label: 'Token' }],
    bindingFields: ['url', 'secret_source'],
    secretSources: ['gcp-secret-manager'],
    deliveries: ['mcp'],
    defaultDelivery: 'mcp',
    defaultLabel: 'destructive',
    test: 'Sends an MCP initialize request.',
  },
  'mcp-oauth': {
    type: 'mcp-oauth',
    title: 'MCP OAuth',
    description: 'An organization OAuth connection managed by the vault.',
    configFields: [
      { name: 'url', label: 'MCP server URL', kind: 'url', required: true },
      { name: 'registration_mode', label: 'Client registration', kind: 'enum', required: true, options: ['dynamic', 'pre-registered'] },
      { name: 'client_id', label: 'Client ID', kind: 'path', required: false },
      { name: 'token_endpoint_auth_method', label: 'Client authentication', kind: 'enum', required: false,
        options: ['none', 'client_secret_basic', 'client_secret_post'] },
      { name: 'scopes', label: 'Scopes', kind: 'string-list', required: false },
      { name: 'extra_parameters', label: 'Authorization parameters', kind: 'object', required: false,
        help: 'Optional prompt, access_type and login_hint.' },
    ],
    secretFields: [{ name: 'client_secret', label: 'Client secret' }],
    providerManagedFields: ['access_token', 'refresh_token'],
    bindingFields: ['url', 'resource', 'issuer', 'iss_supported', 'authorization_endpoint', 'token_endpoint',
      'revocation_endpoint', 'registration_endpoint', 'registration_mode', 'token_endpoint_auth_method',
      'client_id', 'redirect_uri', 'scopes', 'extra_parameters'],
    deliveries: ['mcp'],
    defaultDelivery: 'mcp',
    defaultLabel: 'destructive',
    test: 'Initializes the MCP connection and lists its tools.',
  },
};
