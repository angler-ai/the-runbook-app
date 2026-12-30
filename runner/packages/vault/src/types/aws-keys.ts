// `aws-keys`: an IAM user's access key. The gateway signs each request with it
// (AWS Signature Version 4), so neither half ever reaches a sandbox. The
// binding is the exact hosts derived from the regions and services.
//
// Both halves are one secret field, sealed as JSON: they rotate together, and
// a release is pinned to one version of the pair. They are split again only
// here, on the way to the gateway, so each is redacted on its own.
import { AWS_IDENTITY_BODY, AWS_KEYS, awsDestinations, awsTestDestination, parseAwsKeys } from '@runbook/runner-shared/aws-services';
import { VaultError } from '../errors.ts';
import { canonicalGroups, invalid, record } from './common.ts';
import type { CredentialTypeImpl } from './index.ts';

export const awsKeys: CredentialTypeImpl = {
  type: AWS_KEYS,
  secretFields: ['keys'],
  deliveries: ['proxy'],
  binding(config, groups) {
    try {
      return { ...awsDestinations(record(config)), groups: canonicalGroups(groups) };
    } catch (error) {
      if (error instanceof VaultError) throw error;
      throw invalid((error as Error).message);
    }
  },
  releaseFields(value) {
    try {
      return { ...parseAwsKeys(value) };
    } catch (error) {
      throw new VaultError(400, 'secret.invalid', `invalid AWS keys: ${(error as Error).message}`);
    }
  },
  testRequest(binding) {
    const destination = awsTestDestination(binding);
    if (!destination) throw invalid('regions must list at least one region');
    return { method: 'POST', url: `https://${destination.host}/`, body: AWS_IDENTITY_BODY };
  },
};
