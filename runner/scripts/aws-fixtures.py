"""Regenerates the AWS test fixtures from botocore (Apache-2.0, Amazon.com, Inc.):

  packages/gateway/test/fixtures/aws-sigv4.json      requests signed by botocore's own signer
  packages/shared/test/fixtures/aws-services.json    service facts the catalog is checked against

  uv run --no-project --with botocore==1.45.10 python -I runner/scripts/aws-fixtures.py

It makes no network calls. The keys are AWS's documented examples.
"""
import datetime
import json
import pathlib
import re
from unittest import mock

import botocore
import botocore.auth
import botocore.session
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials

RUNNER = pathlib.Path(__file__).resolve().parent.parent
KEYS = Credentials('AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')
NOW = datetime.datetime(2015, 8, 30, 12, 36, 0, tzinfo=datetime.timezone.utc)
FORM = 'application/x-www-form-urlencoded; charset=utf-8'
JSON = 'application/x-amz-json-1.1'

# name, service, region, method, host, target as sent, headers, body
CASES = [
    ('empty GET', 'iam', 'us-east-1', 'GET', 'iam.amazonaws.com', '/', {}, ''),
    ('query order', 'iam', 'us-east-1', 'GET', 'iam.amazonaws.com', '/?Version=2010-05-08&Action=ListUsers', {}, ''),
    ('repeated names', 'ec2', 'us-east-1', 'GET', 'ec2.us-east-1.amazonaws.com', '/?b=2&a=2&a=1&A=3&a=', {}, ''),
    ('query encoding', 'ec2', 'us-east-1', 'GET', 'ec2.us-east-1.amazonaws.com',
     '/?name=a%20b%2Fc%2Bd%3De%26f&star=%2A&tilde=~&percent=%25&utf8=%E1%88%B4', {}, ''),
    ('empty POST', 'lambda', 'eu-west-1', 'POST', 'lambda.eu-west-1.amazonaws.com', '/2015-03-31/functions/f/versions', {}, ''),
    ('JSON body', 'logs', 'us-east-1', 'POST', 'logs.us-east-1.amazonaws.com', '/',
     {'content-type': JSON, 'x-amz-target': 'Logs_20140328.DescribeLogGroups'}, '{"limit":2}'),
    ('UTF-8 body', 'logs', 'us-east-1', 'POST', 'logs.us-east-1.amazonaws.com', '/',
     {'content-type': JSON, 'x-amz-target': 'Logs_20140328.FilterLogEvents'}, '{"filterPattern":"café ☕ 日本"}'),
    ('form body', 'sts', 'us-east-1', 'POST', 'sts.us-east-1.amazonaws.com', '/',
     {'content-type': FORM}, 'Action=GetCallerIdentity&Version=2011-06-15'),
    ('ARN in path', 'lambda', 'us-east-1', 'GET', 'lambda.us-east-1.amazonaws.com',
     '/2015-03-31/functions/arn%3Aaws%3Alambda%3Aus-east-1%3A123456789012%3Afunction%3Amy-fn/configuration?Qualifier=%24LATEST', {}, ''),
    ('slash, space and UTF-8 in path', 'elasticfilesystem', 'us-east-1', 'GET', 'elasticfilesystem.us-east-1.amazonaws.com',
     '/a%2Fb/c%20d/%E1%88%B4/', {}, ''),
    ('other headers', 'route53', 'us-east-1', 'GET', 'route53.amazonaws.com', '/2013-04-01/hostedzone',
     {'if-match': '"abc"', 'accept': '*/*', 'amz-sdk-request': 'attempt=1; max=3', 'user-agent': 'not signed'}, ''),
]


class Clock(datetime.datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW

    @classmethod
    def utcnow(cls):
        return NOW.replace(tzinfo=None)


def vectors():
    for name, service, region, method, host, target, headers, body in CASES:
        request = AWSRequest(method=method, url=f'https://{host}{target}', headers=dict(headers), data=body.encode())
        patches = [mock.patch.object(botocore.auth.datetime, 'datetime', Clock)] if hasattr(botocore.auth.datetime, 'datetime') \
            else [mock.patch.object(botocore.auth, 'datetime', Clock)]
        if hasattr(botocore.auth, 'get_current_datetime'):
            patches.append(mock.patch.object(botocore.auth, 'get_current_datetime', lambda *_a, **_k: NOW.replace(tzinfo=None)))
        for patch in patches:
            patch.start()
        botocore.auth.SigV4Auth(KEYS, service, region).add_auth(request)
        for patch in patches:
            patch.stop()
        assert request.headers['X-Amz-Date'] == '20150830T123600Z', 'the clock was not patched'
        yield {'name': name, 'service': service, 'region': region, 'method': method, 'host': host, 'target': target,
               'headers': headers, 'body': body, 'authorization': request.headers['Authorization']}


# catalog id -> botocore services on that host
SERVICES = {
    'logs': ['logs'], 'cloudwatch': ['cloudwatch'], 'ecs': ['ecs'], 'ec2': ['ec2'], 'rds': ['rds'], 'lambda': ['lambda'],
    'elasticloadbalancing': ['elb', 'elbv2'], 'sqs': ['sqs'], 'sns': ['sns'], 'tagging': ['resourcegroupstaggingapi'],
    'acm': ['acm'], 'application-autoscaling': ['application-autoscaling'], 'autoscaling': ['autoscaling'], 'batch': ['batch'],
    'ce': ['ce'], 'cloudformation': ['cloudformation'], 'cloudfront': ['cloudfront'], 'cloudtrail': ['cloudtrail'],
    'codebuild': ['codebuild'], 'codedeploy': ['codedeploy'], 'codepipeline': ['codepipeline'], 'config': ['config'],
    'dynamodb': ['dynamodb'], 'ecr': ['ecr'], 'eks': ['eks'], 'elasticache': ['elasticache'], 'elasticfilesystem': ['efs'],
    'es': ['opensearch', 'es'], 'events': ['events'], 'iam': ['iam'], 'kms': ['kms'], 'organizations': ['organizations'],
    'redshift': ['redshift'], 'route53': ['route53'], 'secretsmanager': ['secretsmanager'], 'servicequotas': ['service-quotas'],
    'ssm': ['ssm'], 'states': ['stepfunctions'], 'sts': ['sts'], 'wafv2': ['wafv2'], 'xray': ['xray'],
}
READ_NAME = re.compile(r'^(Describe|Get|List|BatchGet|Lookup|Filter)[A-Z]')


def members(shape, seen=frozenset()):
    if shape.name in seen:
        return
    seen = seen | {shape.name}
    if shape.type_name == 'structure':
        for name, member in shape.members.items():
            yield name
            yield from members(member, seen)
    elif shape.type_name == 'list':
        yield from members(shape.member, seen)
    elif shape.type_name == 'map':
        yield from members(shape.value, seen)


def services():
    session = botocore.session.Session()
    for id, names in SERVICES.items():
        hosts, facts = {}, {'target': None, 'json': None, 'signing': None, 'global_region': None}
        session_credentials, get_not_read, post_reads = set(), set(), set()
        for name in names:
            model = session.get_service_model(name)
            facts['signing'] = model.signing_name
            facts['target'] = facts['target'] or model.metadata.get('targetPrefix')
            facts['json'] = facts['json'] or model.metadata.get('jsonVersion')
            for region in ('us-east-1', 'eu-west-1'):
                client = session.create_client(name, region_name=region, aws_access_key_id='x', aws_secret_access_key='y')
                operation = model.operation_model(model.operation_names[0])
                endpoint = client._ruleset_resolver.construct_endpoint(operation, {}, {})
                hosts[region] = endpoint.url.removeprefix('https://')
                for scheme in endpoint.properties.get('authSchemes') or []:
                    if region != 'us-east-1' and scheme.get('signingRegion'):
                        facts['global_region'] = scheme['signingRegion']
            for operation_name in model.operation_names:
                operation = model.operation_model(operation_name)
                if operation.output_shape and {n.lower() for n in members(operation.output_shape)} >= {'sessiontoken', 'secretaccesskey'}:
                    session_credentials.add(operation_name)
                protocols = model.metadata.get('protocols') or [model.metadata.get('protocol')]
                if any(p.startswith('rest-') for p in protocols):
                    method, uri = operation.http['method'], operation.http['requestUri'].split('?')[0]
                    if method in ('GET', 'HEAD') and not READ_NAME.match(operation_name):
                        get_not_read.add(operation_name)
                    if method == 'POST' and READ_NAME.match(operation_name) and '{' not in uri:
                        post_reads.add(uri)
        yield id, {**facts, 'hosts': hosts, 'session_credentials': sorted(session_credentials),
                   'get_not_read': sorted(get_not_read), 'post_reads': sorted(post_reads)}


def write(path, value):
    target = RUNNER / path
    target.parent.mkdir(parents=True, exist_ok=True)
    source = f'botocore {botocore.__version__} (Apache-2.0, Copyright Amazon.com, Inc.), by runner/scripts/aws-fixtures.py'
    target.write_text(json.dumps({'source': source, **value}, indent=1, ensure_ascii=False) + '\n')


write('packages/gateway/test/fixtures/aws-sigv4.json', {'now': '2015-08-30T12:36:00Z', 'access_key_id': KEYS.access_key,
      'secret_access_key': KEYS.secret_key, 'vectors': list(vectors())})
write('packages/shared/test/fixtures/aws-services.json', {'services': dict(services())})
