import { useId, type ReactNode } from 'react';
import { cn } from '../primitives/cn';

export interface FramedCardProps {
  title: ReactNode;
  /** Accessible region name when the visible heading alone is ambiguous. */
  label?: string;
  icon?: ReactNode;
  count?: ReactNode;
  action?: ReactNode;
  headingLevel?: 2 | 3;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  id?: string;
}

export function FramedCard({
  title,
  label,
  icon,
  count,
  action,
  headingLevel = 2,
  children,
  className,
  bodyClassName,
  id,
}: FramedCardProps) {
  const headingId = useId();
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <section
      id={id}
      data-slot="framed-card"
      aria-label={label}
      aria-labelledby={label ? undefined : headingId}
      className={cn('min-w-0 rounded-lg bg-frame ring-1 ring-border', className)}
    >
      <div className="flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-1">
        {icon && (
          <span aria-hidden="true" className="shrink-0 [&_svg]:size-4">
            {icon}
          </span>
        )}
        <Heading id={headingId} className="min-w-0 text-base leading-5 font-medium wrap-anywhere">
          {title}
        </Heading>
        {count != null && <span className="text-fg-muted tabular-nums">{count}</span>}
        {action && (
          <div className="ml-auto text-sm font-medium text-accent [&_a]:inline-flex [&_a]:min-h-11 [&_a]:items-center sm:[&_a]:min-h-0">
            {action}
          </div>
        )}
      </div>
      <div
        className={cn('min-w-0 rounded-lg bg-surface shadow-card ring-1 ring-edge', bodyClassName)}
      >
        {children}
      </div>
    </section>
  );
}
