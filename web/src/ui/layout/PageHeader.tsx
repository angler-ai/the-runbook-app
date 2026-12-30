import type { ReactNode } from 'react';
import { cn } from '../primitives/cn';

export interface PageHeaderProps {
  title: ReactNode;
  status?: ReactNode;
  tabs?: ReactNode;
  description?: ReactNode;
  breadcrumbs?: ReactNode;
  actions?: ReactNode;
  /** Small mono capitals above the title (for example the project). */
  eyebrow?: ReactNode;
  /** A count shown beside the title in a chip. */
  count?: ReactNode;
  className?: string;
}

export function PageHeader({
  title,
  status,
  tabs,
  description,
  breadcrumbs,
  actions,
  eyebrow,
  count,
  className,
}: PageHeaderProps) {
  return (
    <div data-slot="page-header" className={cn('mb-[22px] flex min-w-0 flex-col gap-2', className)}>
      {breadcrumbs && (
        <div data-slot="page-header-breadcrumbs" className="mb-1 text-xs text-fg-muted">
          {breadcrumbs}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 sm:items-start sm:gap-y-3">
        <div
          className={cn(
            'min-w-0 flex-1 sm:basis-48',
            // On phones the actions sit beside a short title, but never between it and its description.
            description ? 'max-sm:basis-full' : 'max-sm:contents',
          )}
        >
          {eyebrow ? (
            <p className="mb-2 max-sm:basis-full font-mono text-[10px] font-medium tracking-[0.12em] text-fg-muted uppercase">
              {eyebrow}
            </p>
          ) : null}
          <div className="flex min-w-0 max-sm:grow max-sm:basis-auto max-sm:max-w-full flex-wrap sm:min-h-[34px] items-center gap-x-3 gap-y-1">
            <h1 className="min-w-0 text-xl leading-[30px] font-semibold tracking-[-0.015em] wrap-anywhere text-fg">
              {title}
            </h1>
            {status}
            {count !== undefined && count !== null ? (
              <span className="shrink-0 rounded border border-border px-1.5 py-0.5 tabular-nums text-2xs leading-none text-fg-muted">
                {count}
              </span>
            ) : null}
          </div>
          {description && (
            <div className="mt-0.5 max-w-2xl text-base leading-5 wrap-anywhere text-fg-muted">
              {description}
            </div>
          )}
        </div>

        {actions && (
          <div
            data-slot="page-header-actions"
            className={cn(
              'flex min-w-0 max-w-full flex-wrap items-center gap-2.5 has-[.contents:empty]:hidden',
              description && 'max-sm:mt-2',
            )}
          >
            {actions}
          </div>
        )}
      </div>
      {tabs && (
        <div data-slot="page-header-tabs" className="mt-1 min-w-0">
          {tabs}
        </div>
      )}
    </div>
  );
}
