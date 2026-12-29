import { useQuery } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { Button } from '../../ui/primitives/button';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { list, listKey } from './api';
import type { useConversation } from './useConversation';

export function ConversationHistory({
  org,
  choose,
  deletion,
  canDelete,
}: {
  org: string;
  choose: (id: string) => void;
  deletion: ReturnType<typeof useConversation>['deletion'];
  canDelete: boolean;
}) {
  const recent = useQuery({
    queryKey: listKey(org),
    queryFn: ({ signal }) => list(org, signal),
  });
  return (
    <div className="min-h-0 overflow-y-auto p-3">
      <p className="px-2 py-3 text-xs text-fg-muted">
        Only you can see these conversations. They are kept for 90 days.
      </p>
      {recent.isPending && <p role="status">Loading conversations…</p>}
      {recent.isError && (
        <p role="alert">
          Could not load history.{' '}
          <Button variant="link" onClick={() => void recent.refetch()}>
            Retry
          </Button>
        </p>
      )}
      {recent.data?.length === 0 && <p className="p-2">No conversations yet.</p>}
      {recent.data?.map((item) => (
        <div key={item.id} className="flex items-center rounded-md hover:bg-hover">
          <button
            className="min-w-0 flex-1 truncate rounded-md px-2 py-3 text-left"
            disabled={deletion.isPending}
            onClick={() => choose(item.id)}
          >
            {item.title || 'Untitled conversation'}
          </button>
          {canDelete && (
            <ConfirmDialog
              destructive
              title="Delete conversation?"
              description={item.title || 'Untitled conversation'}
              confirmLabel="Delete"
              onConfirm={() => deletion.mutate(item.id)}
              trigger={
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={deletion.isPending}
                  aria-label={'Delete ' + item.title}
                >
                  <Trash2 />
                </Button>
              }
            />
          )}
        </div>
      ))}
      {deletion.isError && <p role="alert">Could not delete the conversation. Try again.</p>}
    </div>
  );
}
