import { Fragment, type ComponentType, type ReactNode } from 'react';
import { cn } from '../primitives/cn';

export interface SidebarNavItem {
  id: string;
  label: string;
  /** Consecutive items with the same group share one heading. */
  group?: string;
  href: string;
  icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
  /** A count badge; a string such as "1000+" when the count is a lower bound. */
  count?: number | string;
  active?: boolean;
  /** Not available yet: rendered as text with `note` (for example "Soon"), never as a link. */
  disabled?: boolean;
  note?: string;
}

export interface RenderLinkProps {
  item: SidebarNavItem;
  title?: string;
  className: string;
  children: ReactNode;
}

export interface SidebarNavProps {
  items: SidebarNavItem[];
  renderLink?: (props: RenderLinkProps) => ReactNode;
  className?: string;
  ariaLabel?: string;
  /** Icons only, for the collapsed sidebar's narrow rail: each label is a tooltip and the link's name. */
  compact?: boolean;
}

export const compactClasses =
  'relative flex size-9 items-center justify-center rounded-[7px] transition-colors duration-[120ms] select-none';

export const navRowClasses =
  'group flex min-h-11 w-full items-center gap-2.5 rounded-[7px] px-2 text-base sm:min-h-8 transition-colors duration-[120ms] select-none';

export function SidebarNav({
  items,
  renderLink,
  className,
  ariaLabel = 'Sidebar navigation',
  compact = false,
}: SidebarNavProps) {
  return (
    <nav
      aria-label={ariaLabel}
      className={cn('flex flex-col gap-px', compact && 'items-center gap-1', className)}
    >
      {items.map((item, index) => {
        const Icon = item.icon;
        const compactContent = (
          <>
            {Icon && <Icon className="size-[18px] shrink-0" aria-hidden="true" />}
            <span className="sr-only">
              {item.label}
              {item.count !== undefined && item.count !== 0 ? `, ${item.count}` : ''}
            </span>
            {item.count !== undefined && item.count !== 0 ? (
              <span
                data-slot="sidebar-nav-count"
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-accent px-1 text-center font-mono text-[10px] leading-4 text-accent-fg tabular-nums"
              >
                {item.count}
              </span>
            ) : null}
          </>
        );
        const content = compact ? (
          compactContent
        ) : (
          <>
            {Icon && (
              <Icon
                className={cn('size-4 shrink-0', !item.active && 'text-fg-muted')}
                aria-hidden="true"
              />
            )}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.count !== undefined && item.count !== 0 && (
              <span data-slot="sidebar-nav-count" className="text-sm text-fg-muted tabular-nums">
                {item.count}
              </span>
            )}
            {item.note ? (
              <span className="rounded border border-border-strong px-1 font-mono text-[10px] leading-4 tracking-wide text-fg-muted uppercase">
                {item.note}
              </span>
            ) : null}
          </>
        );

        const title = compact ? item.label : undefined;
        const linkClass = cn(
          compact ? compactClasses : navRowClasses,
          item.disabled
            ? 'cursor-default text-fg-muted'
            : item.active
              ? 'bg-accent-subtle font-medium text-accent-strong'
              : 'text-fg hover:bg-sidebar-hover',
        );
        return (
          <Fragment key={item.id}>
            {!compact && item.group && item.group !== items[index - 1]?.group && (
              <SidebarSectionLabel>{item.group}</SidebarSectionLabel>
            )}
            {item.disabled ? (
              <span aria-disabled="true" title={title} className={linkClass}>
                {content}
              </span>
            ) : renderLink ? (
              renderLink({ item, className: linkClass, children: content, title })
            ) : (
              <a
                href={item.href}
                aria-current={item.active ? 'page' : undefined}
                title={title}
                className={linkClass}
              >
                {content}
              </a>
            )}
          </Fragment>
        );
      })}
    </nav>
  );
}

export function SidebarSectionLabel({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <h2 className={cn('px-2 pt-4 pb-1.5 text-xs leading-4 font-medium text-fg-muted', className)}>
      {children}
    </h2>
  );
}
