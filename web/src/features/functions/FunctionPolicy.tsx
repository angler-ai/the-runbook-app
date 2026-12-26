import { FramedCard } from '../../ui/layout/FramedCard';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { runnerRoots } from '../runner/roots';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Button, Textarea } from '../../ui/primitives';
import { useRunnerStatus } from '../runner/api';
import {
  functionApi,
  functionError,
  useFunctionAccess,
  useFunctionsAvailable,
  type Policy,
} from './api';
import { functionAvailability } from './availability';

export function FunctionPolicy({ project, canManage }: { project: string; canManage: boolean }) {
  const available = useFunctionsAvailable();
  const reasonField = useId();
  const access = useFunctionAccess(project, available && canManage);
  const runner = useRunnerStatus(available && canManage ? access.orgId : undefined);
  const client = useQueryClient();
  const [editing, setEditing] =
    useState<Pick<Policy, 'enabled' | 'editors_can_publish' | 'group_id'>>();
  const [saved, setSaved] = useState(false);
  const [reason, setReason] = useState('');
  const policy = access.policy.data;
  const form = editing ?? policy?.policy;
  const roots = runner.data ? runnerRoots(runner.data) : [];
  const { groups } = functionAvailability(runner.data, project, policy?.policy);
  const save = useMutation({
    mutationFn: async (change: Pick<Policy, 'enabled' | 'editors_can_publish' | 'group_id'>) =>
      functionApi.savePolicy(project, change, policy?.etag),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: functionApi.key(project) });
      setEditing(undefined);
      setSaved(true);
    },
  });
  const reconcile = useMutation({
    mutationFn: (etag: string) => functionApi.reconcile(project, reason.trim(), etag),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: functionApi.key(project) });
      setReason('');
    },
  });
  if (!available || !canManage || !access.browser) return null;
  return (
    <FramedCard
      title="Functions"
      id="function-policy"
      bodyClassName="grid gap-4 p-4 text-sm wrap-anywhere [&_select]:max-w-md [&_input]:max-w-md"
    >
      {access.policy.isPending && <p role="status">Loading function policy…</p>}
      {access.policy.isError && <p role="alert">{functionError(access.policy.error)}</p>}
      {policy?.policy.writes_blocked && (
        <form
          className="grid max-w-lg gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (policy.etag) reconcile.mutate(policy.etag);
          }}
        >
          <p>Writes are blocked until you verify the imported project’s operation history.</p>
          <label htmlFor={reasonField} className="grid gap-1">
            What did you verify?
            <Textarea
              id={reasonField}
              required
              maxLength={2048}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div>
            <Button
              variant="secondary"
              type="submit"
              disabled={!reason.trim() || reconcile.isPending || !policy.etag}
            >
              Reconcile imported receipts
            </Button>
          </div>
          {reconcile.isError && <p role="alert">{functionError(reconcile.error)}</p>}
        </form>
      )}
      {form && (
        <form
          className="grid max-w-lg gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate({
              enabled: form.enabled,
              editors_can_publish: form.editors_can_publish,
              group_id: form.group_id,
            });
          }}
        >
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(event) => {
                setSaved(false);
                setEditing({ ...form, enabled: event.target.checked });
              }}
            />{' '}
            Enable functions
          </label>
          <label className="grid gap-1">
            Native runner group
            <select
              className={nativeSelectClasses}
              value={form.group_id ?? ''}
              onChange={(event) => {
                setSaved(false);
                setEditing({ ...form, group_id: event.target.value || null });
              }}
            >
              <option value="">No runner attached</option>
              {form.group_id && !groups.some(({ id }) => id === form.group_id) && (
                <option value={form.group_id}>{form.group_id} (unavailable)</option>
              )}
              {groups.map(({ id, name }) => (
                <option key={id} value={id}>
                  {roots.find((root) => root.key === id)?.title ?? name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1">
            Who can publish functions
            <select
              className={nativeSelectClasses}
              value={String(form.editors_can_publish)}
              onChange={(event) => {
                setSaved(false);
                setEditing({ ...form, editors_can_publish: event.target.value === 'true' });
              }}
            >
              <option value="false">Project admins</option>
              <option value="true">Project editors and admins with publish access</option>
            </select>
          </label>
          {!groups.length && (
            <a className="text-accent underline" href="/settings/organization?tab=runners">
              Attach a runner
            </a>
          )}
          {save.isError && (
            <p role="alert">
              {functionError(save.error)}{' '}
              <Button
                variant="secondary"
                type="button"
                onClick={() => void access.policy.refetch()}
              >
                Refresh policy
              </Button>
            </p>
          )}
          {saved && <p role="status">Function policy saved.</p>}
          <div>
            <Button type="submit" disabled={!editing || save.isPending || !policy?.etag}>
              Save function policy
            </Button>
          </div>
        </form>
      )}
    </FramedCard>
  );
}
