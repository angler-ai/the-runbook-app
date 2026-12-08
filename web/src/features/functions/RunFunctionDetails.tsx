import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import {
  functionApi,
  receiptLabel,
  useFunctionAccess,
  useFunctionsAvailable,
  useReceipts,
} from './api';
import { FunctionLink } from './FunctionLink';
import { dollars } from '../execution/RunnerStep';
import type { Schemas } from '../../api/client';
import type { OutlineNode } from '../../ui/types';

export function RunFunctionDetails({
  target,
  projectId,
  projectSlug,
  section,
  step,
}: {
  target: NonNullable<OutlineNode['function']>;
  projectId?: string;
  projectSlug?: string;
  section: Schemas['StepSection'];
  step?: Schemas['StepView'];
}) {
  const enabled = useFunctionsAvailable();
  const receipts = useReceipts(projectId, enabled, { step_run_id: section.step_run_id });
  const access = useFunctionAccess(projectId ?? '', Boolean(projectId));
  const pin = step?.function;
  const pinVersion = pin?.version;
  const library = useQuery({
    queryKey: functionApi.key(projectId ?? ''),
    enabled: Boolean(projectId && enabled && target.alias && pinVersion),
    queryFn: () => functionApi.list(projectId!),
  });
  const entry = library.data?.items.find(
    (item) => item.entry.version.function_id === pinVersion?.function_id,
  )?.entry;
  const environment = pin?.environment;
  if (!enabled) return null;
  const linkable = Boolean(
    projectSlug && entry && pinVersion && access.policy.data?.policy.enabled !== false,
  );
  const matching = receipts.data?.pages[0]?.items ?? [];
  const single = matching.length === 1 && !receipts.hasNextPage ? matching[0] : undefined;
  return (
    <section
      aria-label="Function execution"
      className="mt-4 grid gap-2 border-t border-border pt-3 text-sm"
    >
      <h3 className="font-semibold">Function execution</h3>
      <dl className="grid gap-1">
        <div>
          <dt className="inline font-medium">Function </dt>
          <dd className="inline">
            {linkable && entry && pinVersion ? (
              <FunctionLink project={projectSlug!} name={entry.name} version={pinVersion.version}>
                {entry.name} v{pinVersion.version}
              </FunctionLink>
            ) : (
              <>
                {target.alias ?? 'Inline code'}
                {pin?.version && ` · Version ${pin.version.version}`}
              </>
            )}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Runtime </dt>
          <dd className="inline">
            {environment ? `${environment.profile} · ${environment.release}` : target.runtime}
          </dd>
        </div>
        <div>
          <dt className="inline font-medium">Environment </dt>
          <dd className="inline">
            {pin
              ? `${pin.environment_name ?? 'Built-in Environment'} · Version ${pin.environment.environment_version}`
              : (target.environment ?? 'Built-in Environment')}
          </dd>
        </div>
        {environment && (
          <div>
            <dt className="inline font-medium">Image digest </dt>
            <dd className="inline break-all font-mono">{environment.image_digest}</dd>
          </div>
        )}
        {step?.attempt != null && (
          <div>
            <dt className="inline font-medium">Attempt </dt>
            <dd className="inline">{step.attempt}</dd>
          </div>
        )}
        {step?.cost && (
          <div>
            <dt className="inline font-medium">Compute </dt>
            <dd className="inline">{dollars(step.cost.compute_usd)}</dd>
          </div>
        )}
      </dl>
      {projectSlug && !receipts.isError && (
        <>
          <h4 className="font-medium">Receipts</h4>
          <Link
            className="text-accent underline"
            to="/p/$project/receipts"
            params={{ project: projectSlug }}
            search={{ receipt: single?.id, step: single ? undefined : section.step_run_id }}
          >
            {single ? receiptLabel(single.state) : 'Find receipts for this step'}
          </Link>
        </>
      )}
    </section>
  );
}
