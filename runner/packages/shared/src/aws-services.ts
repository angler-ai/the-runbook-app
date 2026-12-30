// The AWS services an `aws-keys` credential can reach, and how the gateway
// reads their requests. Browser-safe: the web form lists the same catalog.
//
// Hosts are derived from this list and never from a wildcard: anyone can own
// a name under amazonaws.com (an API, a public bucket, a function URL).
// Left out on purpose: S3 (a signed request can write to anyone's bucket),
// execute-api and function URLs, Cognito and SSO (unauthenticated calls that
// hand out credentials).
//
// Hosts are part of the credential's destination binding, so an entry's `host`,
// `region` and `global` never change once released. Adding an entry is safe.
// Values are checked against botocore's service models (test/aws-services.test.ts).
import type { Label } from './contracts/core.ts';
import type { RequestPolicy } from './request-policy.ts';

export const AWS_KEYS = 'aws-keys';

export interface AwsService {
  id: string;
  title: string;
  /** The host's first labels, before the region. */
  host: string;
  /** The SigV4 service name, when it isn't `host`. */
  signing?: string;
  /** One host for every region, signed for us-east-1. */
  global?: true;
  /** A regional host that exists in this region only. */
  region?: 'us-east-1';
  /** The operation is in the X-Amz-Target header (this prefix) or an RPC v2 path. */
  target?: string;
  /** The JSON protocol version, when it isn't 1.1. */
  json?: '1.0';
  /** The operation is the Query protocol's Action parameter. */
  query?: true;
  /** The method and path are the operation. */
  rest?: true;
  /** Reads that don't start with a read verb, or REST paths that read with POST. */
  reads?: readonly string[];
}

export const AWS_SERVICES: readonly AwsService[] = [
  { id: 'logs', title: 'CloudWatch Logs', host: 'logs', target: 'Logs_20140328',
    reads: ['StartQuery', 'StopQuery', 'TestMetricFilter'] },
  { id: 'cloudwatch', title: 'CloudWatch', host: 'monitoring', target: 'GraniteServiceVersion20100801', json: '1.0', query: true },
  { id: 'ecs', title: 'ECS', host: 'ecs', target: 'AmazonEC2ContainerServiceV20141113' },
  { id: 'ec2', title: 'EC2 and VPC', host: 'ec2', query: true },
  { id: 'rds', title: 'RDS', host: 'rds', query: true, reads: ['DownloadDBLogFilePortion'] },
  { id: 'lambda', title: 'Lambda', host: 'lambda', rest: true },
  { id: 'elasticloadbalancing', title: 'Elastic Load Balancing', host: 'elasticloadbalancing', query: true },
  { id: 'sqs', title: 'SQS', host: 'sqs', target: 'AmazonSQS', json: '1.0', query: true },
  { id: 'sns', title: 'SNS', host: 'sns', query: true },
  { id: 'tagging', title: 'Resource Groups Tagging', host: 'tagging', target: 'ResourceGroupsTaggingAPI_20170126' },
  { id: 'acm', title: 'Certificate Manager', host: 'acm', target: 'CertificateManager' },
  { id: 'application-autoscaling', title: 'Application Auto Scaling', host: 'application-autoscaling', target: 'AnyScaleFrontendService' },
  { id: 'autoscaling', title: 'EC2 Auto Scaling', host: 'autoscaling', query: true },
  { id: 'batch', title: 'Batch', host: 'batch', rest: true,
    reads: ['/v1/describecomputeenvironments', '/v1/describejobdefinitions', '/v1/describejobqueues', '/v1/describejobs',
      '/v1/describeschedulingpolicies', '/v1/getjobqueuesnapshot', '/v1/listjobs', '/v1/listschedulingpolicies'] },
  { id: 'ce', title: 'Cost Explorer', host: 'ce', region: 'us-east-1', target: 'AWSInsightsIndexService' },
  { id: 'cloudformation', title: 'CloudFormation', host: 'cloudformation', query: true },
  { id: 'cloudfront', title: 'CloudFront', host: 'cloudfront', global: true, rest: true },
  { id: 'cloudtrail', title: 'CloudTrail', host: 'cloudtrail', target: 'com.amazonaws.cloudtrail.v20131101.CloudTrail_20131101' },
  { id: 'codebuild', title: 'CodeBuild', host: 'codebuild', target: 'CodeBuild_20161006' },
  { id: 'codedeploy', title: 'CodeDeploy', host: 'codedeploy', target: 'CodeDeploy_20141006' },
  { id: 'codepipeline', title: 'CodePipeline', host: 'codepipeline', target: 'CodePipeline_20150709' },
  { id: 'config', title: 'Config', host: 'config', target: 'StarlingDoveService',
    reads: ['SelectResourceConfig', 'SelectAggregateResourceConfig'] },
  { id: 'dynamodb', title: 'DynamoDB', host: 'dynamodb', target: 'DynamoDB_20120810', json: '1.0', reads: ['Query', 'Scan', 'TransactGetItems'] },
  { id: 'ecr', title: 'ECR', host: 'api.ecr', signing: 'ecr', target: 'AmazonEC2ContainerRegistry_V20150921' },
  { id: 'eks', title: 'EKS', host: 'eks', rest: true },
  { id: 'elasticache', title: 'ElastiCache', host: 'elasticache', query: true },
  { id: 'elasticfilesystem', title: 'EFS', host: 'elasticfilesystem', rest: true },
  { id: 'es', title: 'OpenSearch Service', host: 'es', rest: true, reads: ['/2021-01-01/opensearch/domain-info'] },
  { id: 'events', title: 'EventBridge', host: 'events', target: 'AWSEvents', reads: ['TestEventPattern'] },
  { id: 'iam', title: 'IAM', host: 'iam', global: true, query: true,
    reads: ['SimulatePrincipalPolicy', 'SimulateCustomPolicy'] },
  { id: 'kms', title: 'KMS', host: 'kms', target: 'TrentService' },
  { id: 'organizations', title: 'Organizations', host: 'organizations', region: 'us-east-1', target: 'AWSOrganizationsV20161128' },
  { id: 'redshift', title: 'Redshift', host: 'redshift', query: true },
  { id: 'route53', title: 'Route 53', host: 'route53', global: true, rest: true },
  { id: 'secretsmanager', title: 'Secrets Manager', host: 'secretsmanager', target: 'secretsmanager' },
  { id: 'servicequotas', title: 'Service Quotas', host: 'servicequotas', target: 'ServiceQuotasV20190624' },
  { id: 'ssm', title: 'Systems Manager', host: 'ssm', target: 'AmazonSSM' },
  { id: 'states', title: 'Step Functions', host: 'states', target: 'AWSStepFunctions', json: '1.0' },
  { id: 'sts', title: 'STS (caller identity only)', host: 'sts', query: true },
  { id: 'wafv2', title: 'WAF', host: 'wafv2', target: 'AWSWAF_20190729' },
  { id: 'xray', title: 'X-Ray', host: 'xray', rest: true,
    reads: ['/GetGroup', '/GetSamplingRules', '/Groups', '/Insight', '/InsightEvents', '/InsightImpactGraph', '/InsightSummaries',
      '/ServiceGraph', '/TimeSeriesServiceStatistics', '/TraceGraph', '/TraceSummaries', '/Traces'] },
];

/** The form's starting selection. */
export const AWS_DEFAULT_SERVICES: readonly string[] = ['logs', 'cloudwatch', 'ecs', 'ec2', 'rds', 'lambda',
  'elasticloadbalancing', 'sqs', 'sns', 'tagging'];

export const MAX_AWS_REGIONS = 10;

const byId = new Map(AWS_SERVICES.map((service) => [service.id, service]));

/** Standard partition regions only: not cn-*, us-gov-* or the isolated partitions. */
const REGION = /^(?:af|ap|ca|eu|il|me|mx|sa|us)-(?:central|north|south|east|west|northeast|northwest|southeast|southwest)-[1-9]$/;

export const isAwsRegion = (value: unknown): value is string => typeof value === 'string' && REGION.test(value);

function awsHost(service: AwsService, region: string) {
  return service.global ? `${service.host}.amazonaws.com` : `${service.host}.${service.region ?? region}.amazonaws.com`;
}

/** Problems name the field, never its value. */
function names(value: unknown, field: string, max: number, valid: (name: unknown) => boolean, expected: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) throw new Error(`${field} must list 1 to ${max} names`);
  if (!value.every(valid)) throw new Error(`${field} must be ${expected}`);
  return [...new Set(value as string[])].sort();
}

/** The destination part of the binding: exact hosts for every service in every region. */
export function awsDestinations(config: Record<string, unknown>) {
  if (Object.keys(config).some((key) => key !== 'regions' && key !== 'services')) throw new Error('only regions and services can be set');
  const regions = names(config.regions, 'regions', MAX_AWS_REGIONS, isAwsRegion, 'standard AWS region names, e.g. us-east-1');
  const services = names(config.services, 'services', AWS_SERVICES.length,
    (name) => typeof name === 'string' && byId.has(name), 'supported AWS service names');
  const hosts = [...new Set(services.flatMap((id) => regions.map((region) => awsHost(byId.get(id)!, region))))].sort();
  return { type: AWS_KEYS, regions, services, hosts };
}

/** What a bound host signs as. Only the binding decides, never the request. */
export function awsDestination(binding: Record<string, unknown>, host: string): { service: AwsService; region: string } | undefined {
  const { regions, services } = binding;
  if (binding.type !== AWS_KEYS || !Array.isArray(regions) || !Array.isArray(services)) return undefined;
  for (const id of services as unknown[]) {
    const service = byId.get(id as string);
    if (!service) continue;
    for (const region of regions as unknown[]) {
      if (isAwsRegion(region) && awsHost(service, region) === host) {
        return { service, region: service.global ? 'us-east-1' : service.region ?? region };
      }
    }
  }
  return undefined;
}

export const AWS_IDENTITY_BODY = 'Action=GetCallerIdentity&Version=2011-06-15';

/** Where Test sends GetCallerIdentity: STS in the first region, listed or not. */
export function awsTestDestination(binding: Record<string, unknown>) {
  const region = Array.isArray(binding.regions) ? binding.regions[0] as unknown : undefined;
  if (binding.type !== AWS_KEYS || !isAwsRegion(region)) return undefined;
  return { host: awsHost(byId.get('sts')!, region), region };
}

/** Route IDs of a write in receipts, whatever the AWS operation was. */
export const AWS_WRITE_ROUTE = 'aws-write';

/** What one function attempt may send through an `aws-keys` connection. The gateway enforces both. */
export const AWS_FUNCTION_LIMITS = { max_requests: 32, max_requests_per_minute: 120 } as const;

/**
 * The gateway classifies AWS requests itself, so the binding has no request
 * policy. The core plans functions and receipts from one: this is its
 * equivalent, with the same limits a function's own policy may have.
 */
export function awsFunctionPolicy(label: Label): RequestPolicy {
  return { version: 1, ...AWS_FUNCTION_LIMITS, routes: [
    { id: 'aws-read', effect: 'read', method: 'POST', path: '/' },
    ...(label === 'read' ? [] : [{ id: AWS_WRITE_ROUTE, effect: 'write' as const, method: 'POST', path: '/' }]),
  ] };
}

/** Obvious stand-ins: the gateway drops whatever the client signs with them. */
export const AWS_PLACEHOLDER_KEYS = {
  AWS_ACCESS_KEY_ID: 'RUNBOOKGATEWAYSIGNS',
  AWS_SECRET_ACCESS_KEY: 'runbook-gateway-signs-requests',
} as const;

/** Variables every sandbox with an `aws-keys` credential gets. */
export function awsEnvironment(regions: readonly string[]): Record<string, string> {
  return {
    ...AWS_PLACEHOLDER_KEYS,
    AWS_REGION: regions[0]!, AWS_DEFAULT_REGION: regions[0]!,
    AWS_EC2_METADATA_DISABLED: 'true', AWS_PAGER: '',
    // `aws ... help` as plain text: it prints each bold letter twice otherwise.
    MANPAGER: 'col -bx',
    // A compressed Query body would hide its operation from the gateway.
    AWS_DISABLE_REQUEST_COMPRESSION: 'true',
  };
}

export interface AwsKeys { access_key_id: string; secret_access_key: string }

/**
 * The credential's one secret field holds both halves as JSON, so they are
 * sealed, pinned and rotated together. A temporary (ASIA) key needs a session
 * token, which isn't supported.
 */
export function parseAwsKeys(value: string): AwsKeys {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = undefined;
  }
  const keys = parsed as Partial<Record<keyof AwsKeys, unknown>> | null | undefined;
  if (typeof keys !== 'object' || !keys || Array.isArray(keys) ||
      Object.keys(keys).sort().join() !== 'access_key_id,secret_access_key') {
    throw new Error('enter {"access_key_id": "...", "secret_access_key": "..."}');
  }
  const { access_key_id, secret_access_key } = keys;
  if (typeof access_key_id === 'string' && access_key_id.startsWith('ASIA')) {
    throw new Error('temporary keys (ASIA...) are not supported; use an IAM user access key');
  }
  if (typeof access_key_id !== 'string' || !/^AKIA[A-Z0-9]{12,124}$/.test(access_key_id)) {
    throw new Error('the access key ID must start with AKIA');
  }
  if (typeof secret_access_key !== 'string' || !/^[A-Za-z0-9/+=]{40,128}$/.test(secret_access_key)) {
    throw new Error('the secret access key must be at least 40 letters, digits, / or +');
  }
  return { access_key_id, secret_access_key };
}
