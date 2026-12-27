import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import { useMe, useMeta } from '../../api/hooks';
import { useProjectMembers } from '../admin/hooks';
import { sessionStore } from '../../api/token-store';
import type { Contract } from './contract';
import type { CompileFunctionFacts } from '../../wasm/runbook';

export const functionsUnavailableMessage = 'This server does not advertise Functions.';
export const useFunctionsAvailable = () => useMeta().data?.capabilities?.functions === true;
export type Policy = {
  enabled: boolean;
  editors_can_publish: boolean;
  group_id: string | null;
  revision: number;
  writes_blocked: boolean;
};
export type Pin = { function_id: string; version: number; digest: string };
export type FunctionVersion = {
  entry: NonNullable<CompileFunctionFacts['library']>[number];
  author: Schemas['ActorRef'];
  created_at_ms: number;
  used_by_count?: number;
};
export type FunctionSource = FunctionVersion & { source: string };
export type Usage = { runbook_id: string; version_id: string; node_id: string; pin: Pin };
export type Page<T> = { items: T[]; next_before?: number | null; next_cursor?: string | null };
export type TestRequest = {
  source: string;
  path?: string;
  runtime: string;
  environment?: string;
  contract?: Contract;
  inputs: Record<string, unknown>;
  connections: Record<string, string>;
  preview?: boolean;
};
export type TestResult = {
  id?: string;
  status: string;
  outputs?: Record<string, unknown>;
  logs?: string[];
  duration_ms?: number;
  cost?: Schemas['StepCost'] | null;
  exit_code?: number | null;
  failure?: string | null;
  detail?: string;
  code_digest?: string;
  excluded_connections?: string[];
  eligible_connections?: string[];
  blocked_writes?: string[];
  receipt?: string | null;
};
export type Environment = {
  name: string;
  status: string;
  replacement?: string | null;
  removal_at?: string | null;
  pin: {
    environment_id: string;
    environment_version: number;
    profile: string;
    release: string;
    image_digest: string;
  };
};
export type ReviewStep = {
  node: string;
  source_digest?: string | null;
  version?: Pin | null;
  inputs?: unknown;
  outputs?: unknown;
  execution?: { environment: Environment['pin'] } | null;
  environment?: Environment | null;
  connections: Record<string, unknown>;
};
export type Review = {
  review_token?: string | null;
  classification?: Schemas['PublishClassification'] | null;
  disposition?: 'direct' | 'proposal' | 'blocked';
  reasons?: Schemas['PublishReachReason'][];
  diagnostics: Issue[];
  blockers: Issue[];
  warnings?: Issue[];
  functions: { before: ReviewStep | null; after: ReviewStep | null }[];
  artifacts?: Record<string, string>;
};
export type Issue = {
  code: string;
  message?: string | null;
  path?: string;
  line?: number | null;
  column?: number | null;
  next_action?: string;
};
export type Receipt = {
  id: string;
  etag: string;
  runbook_id: string;
  node_id: string;
  state: string;
  updated_at_ms: number;
  provider_ref?: string;
  execution_id?: string;
  step_run_id?: string;
  resolution?: { reason: string };
};

const functionsKey = (p: string) => ['projects', p, 'functions'] as const;
const actionHeaders = (etag?: string, key: string = crypto.randomUUID()) => ({
  'Idempotency-Key': key,
  ...(etag ? { 'If-Match': etag } : {}),
});

function body<T>(result: { data?: unknown }): T {
  return result.data as T;
}

export function useFunctionAccess(project: string, enabled: boolean) {
  const me = useMe();
  const scopes = me.data?.credential.scopes ?? [];
  const browser = sessionStore.getKind() === 'cookie' && Boolean(me.data?.user?.id);
  const isOrgAdmin = me.data?.org.role === 'admin' || me.data?.org.role === 'owner';
  const members = useProjectMembers(project, {
    enabled: enabled && Boolean(me.data?.user?.id) && !isOrgAdmin,
  });
  const role = isOrgAdmin
    ? 'admin'
    : members.data?.find(({ user_id }) => user_id === me.data?.user?.id)?.role;
  const author = role === 'admin' || role === 'editor';
  const policy = useQuery({
    queryKey: [...functionsKey(project), 'policy'],
    enabled: enabled && browser && role === 'admin' && scopes.includes('project:admin'),
    retry: false,
    queryFn: async () => {
      const result = await api.GET('/v1/projects/{p}/function-policy', {
        params: { path: { p: project } },
      });
      return {
        policy: body<Policy>(result),
        etag: result.response.headers.get('etag') ?? undefined,
      };
    },
  });
  return {
    userId: me.data?.user?.id,
    orgId: me.data?.org.id,
    canWrite: enabled && scopes.includes('runbooks:write') && (author || !me.data?.user?.id),
    canPublish: enabled && (author || !me.data?.user?.id) && scopes.includes('runbooks:publish'),
    canReadReceipts: enabled && scopes.includes('executions:read'),
    browser,
    policy,
  };
}

export const functionApi = {
  key: functionsKey,
  async list(p: string) {
    return body<Page<FunctionVersion>>(
      await api.GET('/v1/projects/{p}/functions', { params: { path: { p } } }),
    );
  },
  async get(p: string, name: string, number?: number) {
    const result =
      number === undefined
        ? await api.GET('/v1/projects/{p}/functions/{name}', { params: { path: { p, name } } })
        : await api.GET('/v1/projects/{p}/functions/{name}/versions/{number}', {
            params: { path: { p, name, number: String(number) } },
          });
    return {
      version: body<FunctionSource>(result),
      etag: result.response.headers.get('etag') ?? undefined,
    };
  },
  async versions(p: string, name: string, before?: number) {
    return body<Page<FunctionVersion>>(
      await api.GET('/v1/projects/{p}/functions/{name}/versions', {
        params: { path: { p, name }, query: before ? { before } : undefined },
      }),
    );
  },
  async usage(p: string, name: string) {
    return body<Page<Usage>>(
      await api.GET('/v1/projects/{p}/functions/{name}/usage', { params: { path: { p, name } } }),
    );
  },
  async save(
    p: string,
    request: { path: string; name: string; source: string },
    etag: string | undefined,
    key: string,
  ) {
    return body<FunctionVersion>(
      await api.POST('/v1/projects/{p}/functions', {
        params: { path: { p } },
        headers: actionHeaders(etag, key),
        body: request,
      }),
    );
  },
  async savePolicy(
    p: string,
    request: Pick<Policy, 'enabled' | 'editors_can_publish' | 'group_id'>,
    etag: string | undefined,
  ) {
    await api.PUT('/v1/projects/{p}/function-policy', {
      params: { path: { p } },
      headers: actionHeaders(etag),
      body: request,
    });
  },
  async test(p: string, request: TestRequest, key?: string) {
    return body<TestResult>(
      await api.POST('/v1/projects/{p}/function-tests', {
        params: { path: { p } },
        headers: actionHeaders(undefined, key),
        body: request,
      }),
    );
  },
  async result(p: string, test: string) {
    return body<TestResult>(
      await api.GET('/v1/projects/{p}/function-tests/{test}', { params: { path: { p, test } } }),
    );
  },
  async prepare(rb: string, etag: string) {
    return body<Review>(
      await api.POST('/v1/runbooks/{rb}/publish-review', {
        params: { path: { rb }, header: { 'If-Match': etag } },
        body: {},
      }),
    );
  },
  async confirm(rb: string, etag: string, review_token: string, key: string) {
    return body<Schemas['PublishedVersionView'] | Schemas['PublishProposalAccepted']>(
      await api.POST('/v1/runbooks/{rb}/publish-review/confirm', {
        params: { path: { rb }, header: { 'If-Match': etag, 'Idempotency-Key': key } },
        body: { review_token },
      }),
    );
  },
  async reconcile(p: string, reason: string, etag: string) {
    await api.POST('/v1/projects/{p}/function-policy/reconcile-receipts', {
      params: { path: { p } },
      headers: actionHeaders(etag),
      body: { reason },
    });
  },
  async receipts(p: string, filters: ReceiptFilters, cursor?: string) {
    return body<Page<Receipt>>(
      await api.GET('/v1/projects/{p}/function-receipts', {
        params: { path: { p }, query: { ...filters, cursor } },
      }),
    );
  },
  async resolve(
    p: string,
    receipt: Receipt,
    request: { action: 'applied' | 'no_effect_verified'; reason: string; provider_ref?: string },
    key: string,
  ) {
    return body<Receipt>(
      await api.POST('/v1/projects/{p}/function-receipts/{receipt}/resolve', {
        params: { path: { p, receipt: receipt.id } },
        headers: actionHeaders(receipt.etag, key),
        body: request,
      }),
    );
  },
};

/** Guidance for platform failures; any other code is returned unchanged. */
export function functionFailureMessage(code: string): string {
  if (code === 'connection_unavailable') {
    return 'Connection unavailable. Check the vault release policy and credential setup.';
  }
  if (code === 'vault_unavailable') return 'Vault unavailable. Check that the vault is running.';
  if (code === 'artifact_unavailable') {
    return 'Function source unavailable. Check that the runner can reach the core.';
  }
  if (code === 'sandbox_unavailable') return 'Sandbox unavailable. Check the sandbox controller.';
  if (code === 'sandbox_lost') {
    return 'Sandbox lost while the function ran. Check the sandbox controller.';
  }
  if (code === 'output_redacted') {
    return 'An output contained a credential value. Remove secrets from outputs.';
  }
  return code;
}

export function functionError(error: unknown): string {
  if (!(error instanceof Error)) return 'The request could not be completed.';
  if (error instanceof ApiError) {
    const detail = error.errors
      .map(({ message }) => message)
      .filter(Boolean)
      .join(' ');
    const messages: Record<string, string> = {
      'function.head_changed':
        'A newer version was saved. Review the latest version before saving this draft.',
      'function.beta_disabled': 'Enable functions in project settings.',
      'function.publish_forbidden': 'Your project role does not allow publishing function steps.',
      'auth.forbidden': 'Your project role does not allow this action.',
      'receipt.revision_changed': 'This receipt changed. Reload it before resolving.',
      'publish.independent_review_required':
        'This project needs an independent reviewer: someone other than whoever proposed this change, directly or through their agent or token, must approve.',
    };
    return detail || messages[error.code] || error.message;
  }
  return error.message;
}

const receiptLabels: Record<string, string> = {
  reserved: 'Reserved',
  sending: 'Sending',
  confirmed: 'Operation recorded, outputs pending',
  completed: 'Operation recorded',
  outcome_unknown: 'Outcome unknown',
  resolved_no_effect: 'No effect verified',
};

export const receiptLabel = (state: string) =>
  Object.hasOwn(receiptLabels, state) ? receiptLabels[state]! : state;

export type ReceiptFilters = {
  receipt?: string;
  execution_id?: string;
  step_run_id?: string;
  state?: string;
};

export function useReceipts(
  project: string | undefined,
  enabled: boolean,
  filters: ReceiptFilters = {},
) {
  return useInfiniteQuery({
    queryKey: ['operation-receipts', project, filters],
    enabled: Boolean(project) && enabled,
    queryFn: ({ pageParam }) => functionApi.receipts(project!, filters, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    retry: false,
  });
}
