import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { PageHeader, type PageHeaderProps } from '../../ui/layout';

export function AllRunnersBadge() {
  return (
    <span className="rounded-full border border-border bg-surface px-2 py-0.5 text-xs font-medium text-fg-muted">
      All runners
    </span>
  );
}

// The detail query owns the name. Publish it to the shell without a second request.
export const RunnerCrumb = createContext<((title?: string) => void) | undefined>(undefined);
export function RunnerDetailHeader(props: PageHeaderProps & { title: string }) {
  const publish = useContext(RunnerCrumb);
  const title = props.title;
  useLayoutEffect(() => {
    publish?.(title);
    return () => publish?.();
  }, [publish, title]);
  return <PageHeader {...props} />;
}

const Slots = createContext<
  { actions: HTMLDivElement | null; status: HTMLSpanElement | null } | undefined
>(undefined);
export function RunnerHeader({
  title,
  description,
  shared,
  children,
}: {
  title: string;
  description?: string;
  shared: boolean;
  children: ReactNode;
}) {
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<HTMLSpanElement | null>(null);
  return (
    <Slots.Provider value={{ actions, status }}>
      <PageHeader
        title={title}
        description={description}
        status={
          <>
            {shared && <AllRunnersBadge />}
            <span className="contents" ref={setStatus} />
          </>
        }
        actions={<div ref={setActions} className="contents" />}
      />
      {children}
    </Slots.Provider>
  );
}

// Controls stay with the form or list that owns their state.
export function RunnerSlot({
  children,
  slot = 'actions',
}: {
  children: ReactNode;
  slot?: 'actions' | 'status';
}) {
  const targets = useContext(Slots);
  if (!targets) return children;
  const target = targets[slot];
  return target ? createPortal(children, target) : null;
}
