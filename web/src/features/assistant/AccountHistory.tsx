import { lazy, Suspense, useState } from 'react';
import { ArrowLeft, History } from 'lucide-react';
import { Button } from '../../ui/primitives/button';
import { FramedCard } from '../../ui/layout/FramedCard';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from '../../ui/primitives/sheet';
import { ConversationHistory } from './ConversationHistory';
import { useConversation } from './useConversation';

const Messages = lazy(() => import('./Messages'));

function Archive({ org, canDelete }: { org: string; canDelete: boolean }) {
  const { conversation, select, busy, notice, deletion } = useConversation(org);
  const [reading, setReading] = useState(false);
  return (
    <>
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border pr-14 pl-4">
        {reading && (
          <Button
            size="icon"
            variant="ghost"
            aria-label="Conversation history"
            disabled={!!busy}
            onClick={() => setReading(false)}
          >
            <ArrowLeft />
          </Button>
        )}
        <SheetTitle className="truncate">
          {(reading && conversation?.title) || 'Assistant history'}
        </SheetTitle>
        <SheetDescription className="sr-only">Read your past conversations.</SheetDescription>
      </div>
      {reading ? (
        <div className="min-h-0 overflow-y-auto p-4">
          {busy && <p role="status">Loading conversation…</p>}
          {notice && <p role="alert">{notice}</p>}
          {conversation && (
            <Suspense fallback={<p>Loading messages…</p>}>
              <Messages conversation={conversation} disabled readOnly />
            </Suspense>
          )}
        </div>
      ) : (
        <ConversationHistory
          org={org}
          deletion={deletion}
          canDelete={canDelete}
          choose={(id) => {
            setReading(true);
            void select(id);
          }}
        />
      )}
    </>
  );
}

export function AccountHistory({ org, canDelete }: { org: string; canDelete: boolean }) {
  return (
    <FramedCard
      className="mb-5"
      title="Assistant history"
      icon={<History />}
      bodyClassName="flex flex-wrap items-center justify-between gap-3 p-4"
    >
      <p className="text-sm text-fg-muted">
        Your private conversations are kept for 90 days, even when the assistant is off.
      </p>
      <Sheet>
        <SheetTrigger asChild>
          <Button size="inline" variant="link" className="text-sm underline">
            View conversations
          </Button>
        </SheetTrigger>
        <SheetContent
          data-assistant=""
          className="h-dvh w-full max-w-none gap-0 overflow-hidden p-0 text-sm sm:w-[480px]"
        >
          <Archive key={org} org={org} canDelete={canDelete} />
        </SheetContent>
      </Sheet>
    </FramedCard>
  );
}
