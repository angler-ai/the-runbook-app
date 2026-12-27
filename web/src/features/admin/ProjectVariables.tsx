import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError } from '../../api/client';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { FramedCard } from '../../ui/layout/FramedCard';
import { Button } from '../../ui/primitives/button';
import { Input } from '../../ui/primitives/input';
import { Label } from '../../ui/primitives/label';

type Edit = { name: string; declaration: string; value: string; etag: string; existing: boolean };
export function ProjectVariables({ project, admin }: { project: string; admin: boolean }) {
  const client = useQueryClient();
  const [edit, setEdit] = useState<Edit>();
  const [remove, setRemove] = useState<Edit>();
  const variables = useQuery({
    queryKey: ['projects', project, 'variables'],
    queryFn: async () => {
      const { data, response, error } = await api.GET('/v1/projects/{p}/vars', {
        params: { path: { p: project } },
        cache: 'no-store',
      });
      if (!data) throw error;
      return { ...data, etag: response.headers.get('etag') };
    },
  });
  const change = useMutation({
    mutationFn: async ({ item, deleting }: { item: Edit; deleting: boolean }) => {
      const params = { path: { p: project, name: item.name }, header: { 'If-Match': item.etag } };
      const result = deleting
        ? await api.DELETE('/v1/projects/{p}/vars/{name}', { params })
        : await api.PUT('/v1/projects/{p}/vars/{name}', {
            params,
            body: { declaration: JSON.parse(item.declaration), value: JSON.parse(item.value) },
          });
      if (result.error) throw result.error;
    },
    onSuccess: async () => {
      setEdit(undefined);
      setRemove(undefined);
      await client.invalidateQueries({ queryKey: ['projects', project] });
    },
    onError: () => void variables.refetch(),
  });
  const data = variables.data;
  const message =
    change.error instanceof SyntaxError
      ? 'Use valid JSON for the declaration and value.'
      : change.error instanceof ApiError && [412, 428].includes(change.error.status)
        ? 'Variables changed. Compare your edits with the refreshed values before saving again.'
        : change.error instanceof ApiError && change.error.code === 'vars.secret_like'
          ? 'Secret-like values are blocked. Use a connection instead.'
          : 'Could not change this variable. Check permissions, type, default and size.';
  const make = (name?: string): Edit => ({
    name: name ?? '',
    existing: name != null,
    etag: data?.etag ?? '',
    declaration: JSON.stringify(name ? data?.declarations[name] : { type: 'string' }),
    value: JSON.stringify(name ? (data?.values[name] ?? null) : ''),
  });
  const editable = admin && !!data?.etag && !change.isPending && !variables.isError;
  return (
    <FramedCard title="Project variables" bodyClassName="grid gap-3 p-4 text-sm">
      {variables.isError ? (
        <p role="alert">
          Variables unavailable.{' '}
          <Button variant="secondary" onClick={() => void variables.refetch()}>
            Retry
          </Button>
        </p>
      ) : !data ? (
        <p role="status">Loading variables…</p>
      ) : (
        <>
          <p>Runbook readers can see these values. Keep secrets in connections.</p>
          {!Object.keys(data.declarations).length && <p>No variables yet.</p>}
          {Object.keys(data.declarations)
            .sort()
            .map((name) => (
              <div key={name} className="grid gap-2 border-t border-edge pt-3">
                <strong>{name}</strong>
                <code className="wrap-anywhere">
                  {JSON.stringify(data.declarations[name])} · {JSON.stringify(data.values[name])}
                </code>
                {editable && !edit && (
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      onClick={() => {
                        change.reset();
                        setEdit(make(name));
                      }}
                    >
                      Edit {name}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        change.reset();
                        setRemove(make(name));
                      }}
                    >
                      Delete {name}
                    </Button>
                  </div>
                )}
              </div>
            ))}
          {editable && !edit && (
            <Button
              variant="secondary"
              onClick={() => {
                change.reset();
                setEdit(make());
              }}
            >
              Add variable
            </Button>
          )}
          {admin && edit && (
            <form
              className="grid gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (editable && edit.etag === data.etag)
                  change.mutate({ item: edit, deleting: false });
              }}
            >
              {(['name', 'declaration', 'value'] as const).map((key) => (
                <div key={key} className="grid gap-1">
                  <Label htmlFor={'variable-' + key}>
                    {key === 'name'
                      ? 'Name'
                      : key === 'declaration'
                        ? 'Declaration (JSON)'
                        : 'Value (JSON)'}
                  </Label>
                  <Input
                    id={'variable-' + key}
                    required
                    disabled={change.isPending || (key === 'name' && edit.existing)}
                    value={edit[key]}
                    onChange={(e) => setEdit({ ...edit, [key]: e.target.value })}
                  />
                </div>
              ))}
              {change.isError && <p role="alert">{message}</p>}
              {data.etag !== edit.etag ? (
                <Button
                  type="button"
                  disabled={!editable}
                  onClick={() => {
                    change.reset();
                    setEdit({ ...edit, etag: data.etag! });
                  }}
                >
                  Use refreshed revision
                </Button>
              ) : (
                <Button
                  type="submit"
                  disabled={
                    !editable || (!edit.existing && Object.hasOwn(data.declarations, edit.name))
                  }
                >
                  Save variable
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                disabled={change.isPending}
                onClick={() => setEdit(undefined)}
              >
                Cancel
              </Button>
            </form>
          )}
          {admin && remove && (
            <ConfirmDialog
              open
              onOpenChange={(open) => {
                if (!open && !change.isPending) setRemove(undefined);
              }}
              title={'Delete ' + remove.name + '?'}
              description="Runbooks referring to this variable may fail validation."
              destructive
              confirmLabel="Delete"
              confirmDisabled={!editable || remove.etag !== data.etag}
              pending={change.isPending}
              error={change.isError ? message : undefined}
              onConfirm={() => change.mutate({ item: remove, deleting: true })}
            />
          )}
        </>
      )}
    </FramedCard>
  );
}
