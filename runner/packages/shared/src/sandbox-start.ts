// Fixed messages travel alongside the existing sandbox.unavailable code.
// Never relay a Kubernetes Status, pod event, image reference or HTTP body.
export const sandboxStart = {
  policy: 'The cluster refused the sandbox by policy.',
  capacity: 'The cluster has no capacity for the sandbox.',
  pull: 'The cluster could not pull the sandbox image.',
  timeout: 'Timed out waiting for the sandbox to start.',
  refused: 'The cluster refused the sandbox request.',
  unavailable: 'The sandbox could not start.',
  gvisor: 'The sandbox could not run under gVisor. Check gVisor on the sandbox nodes or review runner.sandbox.isolation.',
  network: 'The cluster does not block sandbox network access. Its network plugin (CNI) must enforce NetworkPolicy.',
  hardening: 'The sandbox started without its required security settings.',
} as const;
