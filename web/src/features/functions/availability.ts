import type { RunnerStatus } from '../runner/api';
import type { Environment, Policy } from './api';

export function functionAvailability(
  status: RunnerStatus | undefined,
  project: string,
  policy?: Policy,
) {
  const groups =
    status?.groups.filter(
      (group) =>
        group.kind === 'native' && (group.all_projects || group.projects.includes(project)),
    ) ?? [];
  const heartbeatCutoff = Date.now() - 90_000;
  const workers =
    status?.runners.filter(
      (runner) =>
        groups.some((group) => runner.group_id === group.id) &&
        (!policy?.group_id || runner.group_id === policy.group_id) &&
        runner.kind === 'native' &&
        (runner.last_heartbeat_at ?? 0) > heartbeatCutoff &&
        runner.status === 'ready' &&
        runner.capacity > 0,
    ) ?? [];
  const capabilities = workers.flatMap(({ functions }) =>
    functions?.protocol_version === 1 ? [functions] : [],
  );
  const entries = new Map<string, Environment>();
  for (const release of capabilities.flatMap((cap) => cap.catalog ?? [])) {
    const current = entries.get(release.name);
    if (
      !current ||
      current.pin.environment_version < release.pin.environment_version ||
      (current.pin.environment_version === release.pin.environment_version &&
        release.status === 'retired')
    ) {
      entries.set(release.name, release);
    }
  }
  const environments = [...entries.values()];
  const bindings = Object.fromEntries(
    capabilities.flatMap((cap) => Object.entries(cap.bindings?.[project] ?? {})),
  ) as Record<
    string,
    { pin: { fingerprint: string; permits_mutation: boolean; privilege?: string } }
  >;
  const reason = !status
    ? undefined
    : !groups.length || (policy && !policy.group_id)
      ? 'Attach a compatible native runner in project settings.'
      : status.status !== 'online' || !workers.length
        ? 'Reconnect the native runner group.'
        : !capabilities.length
          ? 'Upgrade the native runner to support function steps.'
          : undefined;
  return {
    groups,
    environments,
    bindings,
    reason,
    canServe: (environment: Environment) =>
      capabilities.some((cap) =>
        cap.environments.some(
          (pin) =>
            pin.environment_id === environment.pin.environment_id &&
            pin.environment_version === environment.pin.environment_version &&
            pin.image_digest === environment.pin.image_digest &&
            pin.release === environment.pin.release,
        ),
      ),
  };
}
