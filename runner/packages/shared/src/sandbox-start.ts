// Fixed messages travel alongside the existing sandbox.unavailable code.
// Never relay a Kubernetes Status, pod event, image reference or HTTP body.
export const sandboxStart = {
  policy: 'The cluster refused the sandbox by policy.',
  capacity: 'The cluster has no capacity for the sandbox.',
  pull: 'The cluster could not pull the sandbox image.',
  timeout: 'Timed out waiting for the sandbox to start.',
  refused: 'The cluster refused the sandbox request.',
  unavailable: 'The sandbox could not start.',
} as const;
