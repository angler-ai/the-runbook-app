// Emit the real controller template for admission and runtime smoke checks.
import { podTemplate } from '../../runner/packages/sandbox-ctl/src/kubernetes-template.ts';

const { SANDBOX_IMAGE, CUSTOM_IMAGE, FUNCTION_IMAGE, UNAPPROVED_IMAGE, SANDBOX_RUNTIME_CLASS = 'runsc-isolated', SANDBOX_PRIORITY_CLASS, SANDBOX_ISOLATION } = process.env;
const mode = process.argv[2] ?? 'standard';
const template = podTemplate(`helm-probe-${mode}`, 'rb-' + 'a'.repeat(64),
  { sub: 'probe', claim_id: 'probe', generation: 1 },
  ({ function: FUNCTION_IMAGE, custom: CUSTOM_IMAGE, unapproved: UNAPPROVED_IMAGE })[mode] ?? SANDBOX_IMAGE,
  'small', 120_000,
  { trustedImage: SANDBOX_IMAGE, ...(SANDBOX_ISOLATION === 'standard' ? { isolation: 'standard' } : { runtimeClassName: SANDBOX_RUNTIME_CLASS }), serviceAccountName: 'pilot-runbook-sandbox',
    priorityClassName: SANDBOX_PRIORITY_CLASS, labels: { 'app.kubernetes.io/instance': 'pilot' } },
  mode === 'function' ? { source: 'print("runbook")', runtime: {
    profile: 'python@3.12', release: '3.12.16', interpreter_path: '/usr/local/bin/python3',
  } } : undefined);
console.log(JSON.stringify(template));
