import { GKE_FUNCTION_RESOURCES } from '@runbook/runner-shared/contracts/function';
import { sourceArguments, type FunctionSandboxTemplate } from './function.ts';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { SandboxSize } from '@runbook/runner-shared/contracts/internal';
import { NODE, SIZES, TRUSTED_HELPER } from './template.ts';

export const SANDBOX_CONTAINER = 'sandbox';
export const SANDBOX_LABEL = 'runbook.dev/sandbox';
export const DIGEST_IMAGE = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
export const KUBE_HELPER = [NODE, '/usr/local/lib/runbook-sandbox.mjs'];

export function sandboxAnnotations(id: string, claims: Pick<GrantClaims, 'sub' | 'claim_id' | 'generation'>) {
  return {
    'runbook.dev/sandbox-id': id,
    'runbook.dev/step-run': claims.sub,
    'runbook.dev/claim-id': claims.claim_id,
    'runbook.dev/generation': String(claims.generation),
  };
}

export function runtimeClassName(value = 'gvisor'): string {
  if (value.length > 253 || !/^[a-z0-9]+(?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9]+(?:[-a-z0-9]*[a-z0-9])?)*$/.test(value)) {
    throw new Error('invalid RUNNER_SANDBOX_RUNTIME_CLASS');
  }
  return value;
}

/** A setup problem in fixed words, safe to log. Startup logs never carry other errors' messages. */
export class SandboxSetupError extends Error {}

export type SandboxIsolation = 'gvisor' | 'standard';

/** Unset means gVisor. Only the exact word `standard` gives gVisor up. */
export function sandboxIsolation(value = 'gvisor'): SandboxIsolation {
  if (value !== 'gvisor' && value !== 'standard') {
    throw new SandboxSetupError('RUNNER_SANDBOX_ISOLATION (runner.sandbox.isolation) must be gvisor or standard');
  }
  return value;
}

export interface KubernetesSandboxOptions {
  priorityClassName?: string;
  isolation?: SandboxIsolation;
  runtimeClassName?: string;
  /** Standard isolation only. A gVisor RuntimeClass carries its own scheduling. */
  nodeSelector?: Record<string, string>;
  tolerations?: { key: string; value: string }[];
  namePrefix?: string;
  serviceAccountName?: string;
  labels?: Record<string, string>;
  trustedImage?: string;
}

export function podTemplate(name: string, id: string, claims: Parameters<typeof sandboxAnnotations>[1],
  image: string, size: SandboxSize, timeoutMs: number, options: KubernetesSandboxOptions = {}, fn?: FunctionSandboxTemplate) {
  if (!DIGEST_IMAGE.test(image)) throw new Error('RUNNER_SANDBOX_IMAGE must be pinned by digest');
  if (options.trustedImage && !DIGEST_IMAGE.test(options.trustedImage)) throw new Error('trusted sandbox image must be pinned by digest');
  const { trustedImage } = options;
  const custom = trustedImage !== undefined && image !== trustedImage;
  const securityContext = {
    readOnlyRootFilesystem: true, privileged: false, allowPrivilegeEscalation: false,
    capabilities: { drop: ['ALL'] },
  };
  const { vcpu, gib } = SIZES[size];
  // Use the Autopilot general-purpose defaults as the smallest profile,
  // including the footprint of the gVisor sandbox.
  const requests = { cpu: `${vcpu * 1000}m`, memory: `${Math.max(2, gib)}Gi`, 'ephemeral-storage': '1Gi' };
  const volumes = [
    { name: 'workspace', path: '/workspace', size: '512Mi' },
    { name: 'tmp', path: '/tmp', size: '256Mi' },
    { name: 'results', path: '/runbook-results', size: '256Mi' },
  ];
  const trusted = { name: 'trusted', emptyDir: { sizeLimit: '32Mi' } };
  const helperRequests = { cpu: '500m', memory: '2Gi', 'ephemeral-storage': '1Gi' };
  if (fn && !trustedImage) throw new Error('function sandbox requires the trusted installation image');
  const source = { name: 'source', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } };
  const scratch = { name: 'scratch', emptyDir: { medium: 'Memory', sizeLimit: '32Mi' } };
  const functionRequests = { cpu: `${GKE_FUNCTION_RESOURCES.vcpu * 1000}m`, memory: '512Mi', 'ephemeral-storage': '1Gi' };
  const stage = fn && { name: 'function-stage', image: trustedImage, imagePullPolicy: 'IfNotPresent',
    command: [TRUSTED_HELPER], args: sourceArguments('kube', fn),
    securityContext, resources: { requests: functionRequests, limits: functionRequests },
    volumeMounts: [{ name: 'trusted', mountPath: '/copy' }, { name: 'source', mountPath: '/runbook-source' }] };
  const placement: { runtimeClassName?: string; nodeSelector?: Record<string, string>; tolerations?: object[] } =
    options.isolation === 'standard' ? {
      ...(options.nodeSelector && { nodeSelector: options.nodeSelector }),
      ...(options.tolerations && { tolerations: options.tolerations.map(({ key, value }) =>
        ({ key, operator: 'Equal', value, effect: 'NoSchedule' })) }),
    } : { runtimeClassName: runtimeClassName(options.runtimeClassName) };
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name, labels: { ...options.labels, [SANDBOX_LABEL]: 'true', ...(fn && { 'runbook.dev/function': 'true' }) }, annotations: sandboxAnnotations(id, claims),
    },
    spec: {
      ...(options.priorityClassName && { priorityClassName: options.priorityClassName }),
      ...placement,
      serviceAccountName: options.serviceAccountName ?? 'sandbox',
      automountServiceAccountToken: false, enableServiceLinks: false,
      restartPolicy: 'Never', activeDeadlineSeconds: Math.ceil(timeoutMs / 1000),
      terminationGracePeriodSeconds: 1,
      securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } },
      ...(fn ? { initContainers: [stage] } : custom && { initContainers: [{
        name: 'trusted-helper', image: trustedImage, imagePullPolicy: 'IfNotPresent',
        command: ['/bin/cp', TRUSTED_HELPER, '/copy/helper'],
        securityContext, resources: { requests: helperRequests, limits: helperRequests },
        volumeMounts: [{ name: 'trusted', mountPath: '/copy' }],
      }] }),
      containers: [{
        name: SANDBOX_CONTAINER, image, imagePullPolicy: 'IfNotPresent',
        command: fn ? [TRUSTED_HELPER, 'function-idle', String(timeoutMs + 3000)] :
          custom ? [TRUSTED_HELPER, 'idle'] : ['/usr/bin/sleep', 'infinity'], workingDir: '/workspace',
        securityContext,
        resources: fn ? { requests: functionRequests, limits: functionRequests } : { requests, limits: requests },
        volumeMounts: fn ? [
          { name: 'scratch', mountPath: '/workspace' }, { name: 'scratch', mountPath: '/dev/shm' },
          { name: 'trusted', mountPath: '/runbook-trusted', readOnly: true },
          { name: 'source', mountPath: '/runbook-source', readOnly: true },
        ] : [
          { name: 'secrets', mountPath: '/run/secrets' },
          ...volumes.map(({ name, path }) => ({ name, mountPath: path })),
          ...(custom ? [{ name: 'trusted', mountPath: '/runbook-trusted', readOnly: true }] : []),
        ],
      }],
      volumes: fn ? [trusted, source, scratch] : [
        { name: 'secrets', emptyDir: { medium: 'Memory', sizeLimit: '2Mi' } },
        ...volumes.map(({ name, size }) => ({ name, emptyDir: { sizeLimit: size } })),
        ...(custom ? [trusted] : []),
      ],
    },
  };
}
