import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import { queryKeys } from '../../api/query-keys';
import { Button } from '../../ui/primitives/button';

export function GitPublishPolicy({ org }: { org: string }) {
  const client = useQueryClient();
  const key = queryKeys.gitPolicy(org);
  const path = { org };
  const policy = useQuery({
    queryKey: key,
    queryFn: async () => {
      const { data, response } = await api.GET('/v1/orgs/{org}/git-publish-policy', {
        params: { path },
        cache: 'no-store',
      });
      return { policy: data!, etag: response.headers.get('etag') };
    },
  });
  const update = useMutation({
    mutationFn: async ({ mode, etag }: { mode: Schemas['GitPublishMode']; etag: string }) => {
      const { data, response } = await api.PUT('/v1/orgs/{org}/git-publish-policy', {
        params: { path, header: { 'If-Match': etag } },
        body: { mode },
      });
      return { policy: data!, etag: response.headers.get('etag') };
    },
    onSuccess: (value) => {
      client.setQueryData(key, value);
      void client.invalidateQueries({ queryKey: ['git'] });
    },
    onError: (error) => {
      if (error instanceof ApiError && [409, 412].includes(error.status)) void policy.refetch();
    },
  });
  const value = policy.data;
  return (
    <section
      aria-labelledby="git-policy-title"
      className="mt-6 grid gap-3 rounded-lg border border-border bg-surface p-6 text-sm"
    >
      <h2 id="git-policy-title" className="font-semibold">
        Publishing from Git needs approval
      </h2>
      <p className="text-fg-muted">
        Approval is required by default, including for organizations created before v0.2.3. CI
        pushes wait for a project publisher to review them.
      </p>
      <p className="text-fg-muted">
        Changing this setting invalidates pending reviews. Submit the folder again under the new
        policy.
      </p>
      {policy.isPending ? <p role="status">Loading Git publishing policy…</p> : null}
      {policy.isError ? (
        <p role="alert">
          The Git publishing policy could not be loaded.{' '}
          <Button size="sm" variant="secondary" onClick={() => void policy.refetch()}>
            Retry
          </Button>
        </p>
      ) : null}
      {value ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status">{value.policy.mode === 'required' ? 'Required' : 'Off'}</p>
          <Button
            size="sm"
            variant="secondary"
            disabled={!value.etag || update.isPending || policy.isFetching}
            onClick={() => {
              if (value.etag)
                update.mutate({
                  etag: value.etag,
                  mode: value.policy.mode === 'required' ? 'off' : 'required',
                });
            }}
          >
            {value.policy.mode === 'required' ? 'Turn off approval' : 'Require approval'}
          </Button>
        </div>
      ) : null}
      {update.isError ? (
        <p role="alert">
          {update.error instanceof ApiError && [409, 412].includes(update.error.status)
            ? 'The policy changed. Review the current setting before trying again.'
            : 'The Git publishing policy could not be changed.'}
        </p>
      ) : null}
    </section>
  );
}
