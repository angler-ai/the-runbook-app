// Maintained request policy presets for common providers. Each builder
// returns a complete v2 policy for an administrator to review and bind; the
// stored binding holds the expanded policy, so a later change to a preset
// never widens an existing connection. Pure, so the web app can share it.
import { parseRequestPolicy, type RequestPolicy, type RequestRule } from './request-policy.ts';

export interface BigQueryQueryOptions {
  /** Project that runs and bills the jobs. */
  project: string;
  /** Job location, for example `US` or `us-central1`. */
  location: string;
  /** Per-query byte ceiling, a decimal Int64 string. */
  max_bytes_billed: string;
  /**
   * `read` (default) lets the caller send query text: grant the identity
   * read-only IAM (BigQuery Data Viewer and Job User), because the gateway
   * cannot tell a SELECT from DML. `write` fixes the reviewed `query` and
   * records a receipt with the DML affected-row count.
   */
  effect?: 'read' | 'write';
  /** Required for `write`: the reviewed statement, using named parameters. */
  query?: string;
  /** Most named query parameters per call (default 16, at most 100). */
  max_parameters?: number;
  /** Most result rows per page (default 100). */
  max_results?: number;
  /** Fixed job labels. */
  labels?: Record<string, string>;
  /** Requests per attempt (default 16, at most 200). */
  max_requests?: number;
}

export interface SlackMessageOptions {
  /** Restrict `channel` to these channel IDs. Omit to allow any channel the token can post in. */
  channels?: string[];
  /** Most caller-built blocks (default 0: plain `text` only; Slack allows 50). */
  max_blocks?: number;
  /** Byte limit for `text` and each block's text (default 3000). */
  max_text_bytes?: number;
  /** Requests per attempt (default 1). */
  max_requests?: number;
}

export interface GitHubIssueCommentOptions {
  owner: string;
  repo: string;
  /** Byte limit for the comment body (default 65536, GitHub's limit). */
  max_body_bytes?: number;
  /** Requests per attempt (default 1). */
  max_requests?: number;
}

const BIGQUERY_TYPES = ['STRING', 'INT64', 'FLOAT64', 'NUMERIC', 'BIGNUMERIC', 'BOOL', 'DATE', 'DATETIME', 'TIME', 'TIMESTAMP', 'BYTES', 'JSON'];
const SLACK_BLOCK_TYPES = ['section', 'context', 'header', 'divider'];

const segment = (value: string, field: string) => {
  if (!/^[A-Za-z0-9_.-]{1,1024}$/.test(value)) throw new Error(`invalid ${field}`);
  return value;
};

function bigQueryPath(project: string): string {
  // Domain-scoped projects ("example.com:project") are valid path segments.
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(project)) throw new Error('invalid project');
  return `/bigquery/v2/projects/${project}`;
}

/** BigQuery `jobs.query` plus result polling for jobs this attempt created. */
export function bigQueryQueryPolicy(options: BigQueryQueryOptions): RequestPolicy {
  const effect = options.effect ?? 'read';
  if (effect === 'write' && !options.query) throw new Error('a write preset needs the reviewed query');
  const base = bigQueryPath(options.project);
  const maxResults = options.max_results ?? 100;
  const parameters = {
    type: 'array', max_items: options.max_parameters ?? 16,
    items: { type: 'object', properties: {
      name: { type: 'string', max_length: 128 },
      type: { type: 'string', max_length: 16, enum: BIGQUERY_TYPES },
      value: { type: 'string', max_length: 4096 },
    } },
  } as const;
  const submit: RequestRule = {
    id: 'query', method: 'POST', path: `${base}/queries`, effect,
    parameters: {
      ...(options.query === undefined && { query: { type: 'string', max_length: 65_536 } }),
      query_parameters: parameters,
      ...(effect === 'read' && { max_results: { type: 'integer', min: 1, max: maxResults } }),
    },
    body: {
      query: options.query ?? { $parameter: 'query' },
      useLegacySql: false,
      location: options.location,
      parameterMode: 'NAMED',
      queryParameters: { $each: 'query_parameters', as: {
        name: { $item: 'name' }, parameterType: { type: { $item: 'type' } }, parameterValue: { value: { $item: 'value' } },
      } },
      timeoutMs: 10_000,
      maxResults: effect === 'read' ? { $parameter: 'max_results' } : 1,
      maximumBytesBilled: options.max_bytes_billed,
      ...(options.labels && { labels: options.labels }),
    },
    ceilings: { '/maximumBytesBilled': options.max_bytes_billed },
    remember: { job_id: '/jobReference/jobId' },
    ...(effect === 'write' && { receipt: {
      provider_ref: ['/jobReference/projectId', '/jobReference/location', '/jobReference/jobId'],
      affected_rows: '/numDmlAffectedRows',
    } }),
  };
  const results: RequestRule = {
    id: 'results', method: 'GET', path: `${base}/queries/{job_id}`, effect: 'read',
    parameters: { job_id: { type: 'string', max_length: 1024 }, max_results: { type: 'integer', min: 1, max: maxResults } },
    query: { location: options.location, timeoutMs: '10000', maxResults: { $parameter: 'max_results' } },
    require_observed: ['job_id'],
  };
  return parseRequestPolicy({ version: 2, max_requests: options.max_requests ?? 16, routes: [submit, results] });
}

function slackMessage(options: SlackMessageOptions, reply: boolean): RequestPolicy {
  const textBytes = options.max_text_bytes ?? 3000;
  const maxBlocks = options.max_blocks ?? 0;
  if (maxBlocks > 50) throw new Error('Slack allows at most 50 blocks');
  const route: RequestRule = {
    id: reply ? 'reply' : 'post', method: 'POST', path: '/api/chat.postMessage', effect: 'write',
    parameters: {
      channel: { type: 'string', max_length: 64, ...(options.channels && { enum: options.channels }) },
      text: { type: 'string', max_length: textBytes },
      ...(reply && { thread_ts: { type: 'string', max_length: 32 }, reply_broadcast: { type: 'boolean' } }),
      ...(maxBlocks > 0 && { blocks: { type: 'array', max_items: maxBlocks, items: { type: 'object', properties: {
        type: { type: 'string', max_length: 16, enum: SLACK_BLOCK_TYPES },
        text: { type: 'string', max_length: textBytes },
      } } } }),
    },
    body: {
      channel: { $parameter: 'channel' },
      text: { $parameter: 'text' },
      ...(reply && { thread_ts: { $parameter: 'thread_ts' }, reply_broadcast: { $parameter: 'reply_broadcast' } }),
      unfurl_links: false,
      unfurl_media: false,
      ...(maxBlocks > 0 && { blocks: { $each: 'blocks', by: 'type', as: {
        section: { type: 'section', text: { type: 'mrkdwn', text: { $item: 'text' } } },
        context: { type: 'context', elements: [{ type: 'mrkdwn', text: { $item: 'text' } }] },
        header: { type: 'header', text: { type: 'plain_text', text: { $item: 'text' } } },
        divider: { type: 'divider' },
      } } }),
    },
    // Slack answers HTTP 200 with ok:false on failure.
    receipt: { provider_ref: ['/channel', '/ts'], require: { '/ok': true } },
  };
  return parseRequestPolicy({ version: 2, max_requests: options.max_requests ?? 1, routes: [route] });
}

/** Slack `chat.postMessage` to a channel. */
export function slackPostMessagePolicy(options: SlackMessageOptions = {}): RequestPolicy {
  return slackMessage(options, false);
}

/** Slack `chat.postMessage` as a reply in an existing thread. */
export function slackThreadReplyPolicy(options: SlackMessageOptions = {}): RequestPolicy {
  return slackMessage(options, true);
}

/** GitHub REST: create one comment on an issue or pull request in one repository. */
export function gitHubIssueCommentPolicy(options: GitHubIssueCommentOptions): RequestPolicy {
  const route: RequestRule = {
    id: 'comment', method: 'POST',
    path: `/repos/${segment(options.owner, 'owner')}/${segment(options.repo, 'repo')}/issues/{issue_number}/comments`,
    effect: 'write',
    parameters: {
      issue_number: { type: 'integer', min: 1, max: 2_147_483_647 },
      body: { type: 'string', max_length: options.max_body_bytes ?? 65_536 },
    },
    body: { body: { $parameter: 'body' } },
    receipt: { provider_ref: ['/html_url'] },
  };
  return parseRequestPolicy({ version: 2, max_requests: options.max_requests ?? 1, routes: [route] });
}

export function pagerDutyPolicy(): RequestPolicy {
  const text = (max_length: number) => ({ type: 'string', max_length });
  return parseRequestPolicy({ version: 2, max_requests: 1, max_requests_per_minute: 30, routes: [{
    id: 'enqueue', method: 'POST', path: '/v2/enqueue', effect: 'write',
    parameters: {
      event_action: { ...text(7), enum: ['trigger', 'resolve'] },
      dedup_key: text(255), summary: text(1024), source: text(255),
      severity: { ...text(8), enum: ['critical', 'error', 'warning', 'info'] },
      links: { type: 'array', max_items: 1, items: { type: 'object', properties: { href: text(2048) } } },
      details: { type: 'array', max_items: 8, items: { type: 'object', properties: { name: text(64), value: text(512) } } },
    },
    body: {
      routing_key: { $credential: true }, event_action: { $parameter: 'event_action' }, dedup_key: { $parameter: 'dedup_key' },
      payload: { summary: { $parameter: 'summary' }, severity: { $parameter: 'severity' }, source: { $parameter: 'source' },
        custom_details: { fields: { $parameter: 'details' } } },
      links: { $parameter: 'links' },
    },
    omit_when: { parameter: 'event_action', equals: 'resolve', fields: ['payload', 'links'] },
  }] });
}

export const REQUEST_POLICY_PRESETS = {
  pagerduty: pagerDutyPolicy,
  'bigquery-query': bigQueryQueryPolicy,
  'slack-post-message': slackPostMessagePolicy,
  'slack-thread-reply': slackThreadReplyPolicy,
  'github-issue-comment': gitHubIssueCommentPolicy,
} as const;

export type RequestPolicyPresetName = keyof typeof REQUEST_POLICY_PRESETS;

export function requestPolicyPreset(name: string, options: unknown): RequestPolicy {
  if (!Object.hasOwn(REQUEST_POLICY_PRESETS, name)) throw new Error(`unknown request policy preset: ${name}`);
  const build = REQUEST_POLICY_PRESETS[name as RequestPolicyPresetName] as (options: unknown) => RequestPolicy;
  return build(options ?? {});
}
