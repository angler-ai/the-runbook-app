import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import { FramedCard } from '../../ui/layout/FramedCard';
import { Button, Input, Label } from '../../ui/primitives';

const path = '/v1/orgs/{org}/projects/{project}/function-capacity';
export function FunctionLimit({ org, project }: { org: string; project: string }) {
  const params = { path: { org, project } };
  const [draft, setDraft] = useState<string>();
  const limit = useQuery({
    queryKey: ['function-limit', org, project],
    queryFn: async () => (await api.GET(path, { params })).data!,
  });
  const save = useMutation({
    mutationFn: async (slots: number | null) => api.PUT(path, { params, body: { slots } }),
    onSuccess: async () => {
      await limit.refetch();
      setDraft(undefined);
    },
  });
  return (
    <FramedCard title="Concurrent functions" bodyClassName="p-4">
      <form
        className="grid max-w-lg gap-2 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft !== undefined) save.mutate(draft === '' ? null : Number(draft));
        }}
      >
        <Label htmlFor="function-limit">Maximum running at once</Label>
        <Input
          id="function-limit"
          type="number"
          min="1"
          max="2147483647"
          placeholder="No project limit"
          disabled={!limit.data || save.isPending}
          value={draft ?? limit.data?.slots ?? ''}
          onChange={(e) => {
            setDraft(e.target.value);
            save.reset();
          }}
        />
        <p className="text-fg-muted">
          Extra function steps and webhook calls wait for a slot. Leave blank for no project limit.
          The installation limit still applies.
        </p>
        {(limit.error || save.error) && (
          <p role="alert">Could not {limit.error ? 'load' : 'save'} the function limit.</p>
        )}
        {save.isSuccess && <p role="status">Function limit saved.</p>}
        <div>
          <Button type="submit" disabled={draft === undefined || save.isPending}>
            Save limit
          </Button>
        </div>
      </form>
    </FramedCard>
  );
}
