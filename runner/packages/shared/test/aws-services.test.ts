import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AWS_DEFAULT_SERVICES, AWS_KEYS, AWS_SERVICES, awsDestination, awsDestinations, awsEnvironment, awsFunctionPolicy, isAwsRegion, parseAwsKeys } from '../src/aws-services.ts';
import { CREDENTIAL_TYPES } from '../src/credential-types.ts';
import { parseRequestPolicy } from '../src/request-policy.ts';

interface Facts {
  target: string | null; json: string | null; signing: string; global_region: string | null; hosts: Record<string, string>;
  session_credentials: string[]; get_not_read: string[]; post_reads: string[];
}
const { services: botocore } = JSON.parse(readFileSync(new URL('./fixtures/aws-services.json', import.meta.url), 'utf8')) as
  { services: Record<string, Facts> };

const EXAMPLE = { access_key_id: 'AKIAIOSFODNN7EXAMPLE', secret_access_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };

describe('AWS service catalog', () => {
  it('matches the hosts, signing names and protocols botocore uses', () => {
    expect(Object.keys(botocore).sort()).toEqual(AWS_SERVICES.map(({ id }) => id).sort());
    for (const service of AWS_SERVICES) {
      const facts = botocore[service.id]!;
      for (const [region, host] of Object.entries(facts.hosts)) {
        const { hosts, ...binding } = awsDestinations({ regions: [region], services: [service.id] });
        expect(hosts, service.id).toEqual([host]);
        expect(awsDestination(binding, host), service.id).toEqual({ service,
          region: facts.global_region ?? region });
      }
      expect(service.signing ?? service.host, service.id).toBe(facts.signing);
      expect(service.target ?? null, service.id).toBe(service.rest || !service.target ? null : facts.target);
      if (service.target) expect(service.json ?? '1.1', service.id).toBe(facts.json);
      // One protocol family each: the operation is never looked for in two places.
      expect(Boolean(service.rest), service.id).toBe(!service.target && !service.query);
      if (service.rest) {
        for (const path of service.reads ?? []) expect(facts.post_reads, `${service.id} ${path}`).toContain(path);
        // Every GET is a lookup. The two exceptions only compute an answer.
        expect(facts.get_not_read.filter((name) => name !== 'TestDNSAnswer'), service.id).toEqual([]);
      }
    }
  });

  it('knows every call that returns AWS session credentials', () => {
    const found = Object.entries(botocore).filter(([id]) => id !== 'sts')
      .flatMap(([id, { session_credentials: names }]) => names.map((name) => `${id}.${name}`));
    expect(found.sort()).toEqual(['codepipeline.GetJobDetails', 'codepipeline.GetThirdPartyJobDetails',
      'codepipeline.PollForJobs', 'ssm.GetAccessToken']);
  });

  it('never lists S3 or a host anyone can own', () => {
    const { hosts } = awsDestinations({ regions: ['us-east-1', 'eu-west-1'], services: AWS_SERVICES.map(({ id }) => id) });
    expect(hosts.length).toBeGreaterThan(70);
    for (const host of hosts) {
      expect(host).toMatch(/^(?:api\.)?[a-z0-9-]+(?:\.[a-z]+-[a-z]+-\d)?\.amazonaws\.com$/);
      expect(host).not.toMatch(/s3|execute-api|lambda-url|cognito|signin|sso|\*/);
    }
    expect(new Set(hosts).size).toBe(hosts.length);
  });

  it('starts the form with the common lookups', () => {
    expect(AWS_DEFAULT_SERVICES.every((id) => AWS_SERVICES.some((service) => service.id === id))).toBe(true);
    expect(CREDENTIAL_TYPES['aws-keys'].configFields[1]!.options).toEqual(AWS_SERVICES.map(({ id }) => id));
  });
});

describe('AWS destinations', () => {
  it('is the same for any order or repeats', () => {
    expect(awsDestinations({ regions: ['us-west-2', 'us-east-1', 'us-west-2'], services: ['sts', 'logs', 'iam'] })).toEqual({
      type: AWS_KEYS, regions: ['us-east-1', 'us-west-2'], services: ['iam', 'logs', 'sts'],
      hosts: ['iam.amazonaws.com', 'logs.us-east-1.amazonaws.com', 'logs.us-west-2.amazonaws.com',
        'sts.us-east-1.amazonaws.com', 'sts.us-west-2.amazonaws.com'],
    });
  });

  it.each([
    [{}, 'regions'], [{ regions: [], services: ['logs'] }, 'regions'], [{ regions: ['us-east-1'], services: [] }, 'services'],
    [{ regions: 'us-east-1', services: ['logs'] }, 'regions'], [{ regions: ['us-east-1'], services: ['s3'] }, 'services'],
    [{ regions: ['us-east-1'], services: ['execute-api'] }, 'services'], [{ regions: ['us-east-1'], services: ['__proto__'] }, 'services'],
    [{ regions: ['cn-north-1'], services: ['logs'] }, 'regions'], [{ regions: ['us-gov-west-1'], services: ['logs'] }, 'regions'],
    [{ regions: ['us-east-1.evil'], services: ['logs'] }, 'regions'], [{ regions: ['*'], services: ['logs'] }, 'regions'],
    [{ regions: ['us-east-1\n'], services: ['logs'] }, 'regions'],
    [{ regions: ['us-east-1'], services: ['logs'], hosts: ['evil.amazonaws.com'] }, 'only regions'],
  ])('refuses %j', (config, message) => {
    expect(() => awsDestinations(config)).toThrow(message);
  });

  it('finds nothing for a host outside the binding', () => {
    const binding = awsDestinations({ regions: ['us-east-1'], services: ['logs', 'iam'] });
    for (const host of ['logs.eu-west-1.amazonaws.com', 'ecs.us-east-1.amazonaws.com', 'logs.us-east-1.amazonaws.com.evil.example', 'iam.us-east-1.amazonaws.com']) {
      expect(awsDestination(binding, host)).toBeUndefined();
    }
    expect(awsDestination({ ...binding, type: 'secret' }, 'iam.amazonaws.com')).toBeUndefined();
  });

  it('accepts current standard regions', () => {
    for (const region of ['us-east-1', 'us-west-2', 'eu-central-2', 'ap-southeast-7', 'me-central-1', 'af-south-1', 'il-central-1', 'mx-central-1', 'ca-west-1', 'sa-east-1', 'ap-east-2']) {
      expect(isAwsRegion(region), region).toBe(true);
    }
  });
});

describe('AWS keys', () => {
  it('takes one IAM user key pair', () => {
    expect(parseAwsKeys(JSON.stringify(EXAMPLE))).toEqual(EXAMPLE);
  });
  it.each([
    ['', '"access_key_id"'], ['AKIAIOSFODNN7EXAMPLE', '"access_key_id"'], ['null', '"access_key_id"'],
    [JSON.stringify({ ...EXAMPLE, session_token: 'x' }), '"access_key_id"'],
    [JSON.stringify({ ...EXAMPLE, access_key_id: 'ASIAIOSFODNN7EXAMPLE' }), 'temporary'],
    [JSON.stringify({ ...EXAMPLE, access_key_id: 'rb-placeholder-1' }), 'AKIA'],
    [JSON.stringify({ ...EXAMPLE, secret_access_key: 'short' }), '40'],
    [JSON.stringify({ ...EXAMPLE, secret_access_key: `${EXAMPLE.secret_access_key}\n` }), '40'],
  ])('refuses %#', (value, message) => {
    expect(() => parseAwsKeys(value)).toThrow(message);
    try { parseAwsKeys(value); } catch (error) { expect((error as Error).message).not.toContain('wJalr'); }
  });
});

it('publishes function rules the core accepts', () => {
  for (const label of ['read', 'write', 'destructive'] as const) {
    const policy = parseRequestPolicy(awsFunctionPolicy(label));
    expect(policy.routes.some(({ effect }) => effect === 'write')).toBe(label !== 'read');
  }
});

it('gives the CLI stand-in keys that are not key-shaped', () => {
  const env = awsEnvironment(['eu-west-1', 'us-east-1']);
  expect(env).toMatchObject({ AWS_REGION: 'eu-west-1', AWS_DEFAULT_REGION: 'eu-west-1', AWS_EC2_METADATA_DISABLED: 'true', AWS_PAGER: '' });
  expect(env.AWS_ACCESS_KEY_ID).not.toMatch(/^A[KS]IA/);
});
