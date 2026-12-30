import { sessionStore } from '../../api/token-store';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api/client';
import { fetchAllPages, useMe } from '../../api/hooks';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { Button } from '../../ui/primitives/button';
import { FramedCard } from '../../ui/layout/FramedCard';
import { useOrgContext } from '../context/OrgContext';

export function WaitingReviews({
  project,
  mine = false,
  className,
}: {
  project?: string;
  mine?: boolean;
  className?: string;
}) {
  const me = useMe();
  const { projects } = useOrgContext();
  const client = useQueryClient();
  const scopes = me.data?.credential.scopes;
  const [selected, setSelected] = useState<{ p: string; proposal: string }>();
  const enabled =
    !sessionStore.isPatSession() &&
    !!scopes?.includes('runbooks:read') &&
    scopes.includes('runbooks:publish');
  const query = useQuery({
    queryKey: ['waiting-reviews', me.data?.user?.id, project, mine],
    enabled,
    retry: false,
    gcTime: 0,
    refetchInterval: 60000,
    queryFn: () =>
      fetchAllPages(
        async (cursor) => {
          const { data, error } = await api.GET('/v1/me/publication-reviews', {
            params: { query: { project, view: mine ? 'mine' : 'review', cursor, limit: 100 } },
          });
          if (!data) throw error;
          return data;
        },
        { requireComplete: true },
      ),
  });
  const withdraw = useMutation({
    mutationFn: async (path: { p: string; proposal: string }) => {
      const { error } = await api.POST('/v1/projects/{p}/publish-proposals/{proposal}/withdraw', {
        params: { path },
      });
      if (error) throw error;
    },
    onSuccess: () => setSelected(undefined),
    onSettled: () => client.invalidateQueries({ queryKey: ['waiting-reviews'] }),
  });
  if (!enabled) return null;
  if (query.isError)
    return (
      <p role="alert">
        Could not load {mine ? 'your submissions' : 'publication reviews'}.{' '}
        <Button variant="secondary" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </p>
    );
  const rows = query.data?.filter((row) => projects.some((p) => p.id === row.project_id));
  if (!rows?.length) return null;
  return (
    <FramedCard
      title={(mine ? 'My open submissions' : 'Publication reviews') + ' (' + rows.length + ')'}
      className={className}
      bodyClassName="divide-y divide-edge"
    >
      {rows.map((row) => {
        const p = projects.find((p) => p.id === row.project_id)!;
        return (
          <div
            key={row.proposal_id}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm"
          >
            <Link
              className="underline"
              to="/p/$project/publish-proposals/$proposal"
              params={{ project: p.slug, proposal: row.proposal_id }}
            >
              {p.title} / {row.slug}
            </Link>
            <span>Expires {new Date(row.expires_at).toLocaleString()}</span>
            {mine && (
              <Button
                variant="secondary"
                onClick={() => {
                  withdraw.reset();
                  setSelected({ p: p.id, proposal: row.proposal_id });
                }}
              >
                Withdraw
              </Button>
            )}
          </div>
        );
      })}
      {selected && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open && !withdraw.isPending) setSelected(undefined);
          }}
          title="Withdraw submission?"
          description="This closes the proposal. You can submit another review from the draft."
          destructive
          confirmLabel="Withdraw"
          pending={withdraw.isPending}
          error={
            withdraw.isError ? 'Could not withdraw. Refresh to check the proposal.' : undefined
          }
          onConfirm={() => withdraw.mutate(selected)}
        />
      )}
    </FramedCard>
  );
}
