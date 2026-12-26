import { ChevronRight } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { cn } from '../primitives/cn';

export interface BreadcrumbItem {
  label: string;
  href?: string;
}

export interface BreadcrumbsProps {
  items: BreadcrumbItem[];
  renderLink?: (props: { href: string; className: string; children: ReactNode }) => ReactNode;
  className?: string;
  showAncestorsOnMobile?: boolean;
}

const linkClass = 'rounded-sm hover:text-fg';

export function Breadcrumbs({
  items,
  renderLink,
  className,
  showAncestorsOnMobile = false,
}: BreadcrumbsProps) {
  return (
    <nav aria-label="Breadcrumb" className={cn('min-w-0', className)}>
      <ol className="flex min-w-0 items-center gap-2 text-base text-fg-muted">
        {items.map((item, index) => {
          const last = index === items.length - 1;
          return (
            <Fragment key={`${index}-${item.label}`}>
              {index > 0 ? (
                <li
                  aria-hidden="true"
                  className={cn(
                    'shrink-0 items-center',
                    showAncestorsOnMobile ? 'flex' : 'hidden sm:flex',
                  )}
                >
                  <ChevronRight className="size-3.5 text-fg-muted" />
                </li>
              ) : null}
              <li
                className={cn(
                  'min-w-0 truncate',
                  last
                    ? cn('font-medium text-fg', showAncestorsOnMobile && 'max-w-[50%] shrink-0')
                    : !showAncestorsOnMobile && 'hidden sm:block',
                )}
              >
                {last || !item.href ? (
                  <span title={item.label} aria-current={last ? 'page' : undefined}>
                    {item.label}
                  </span>
                ) : renderLink ? (
                  renderLink({ href: item.href, className: linkClass, children: item.label })
                ) : (
                  <a href={item.href} className={linkClass}>
                    {item.label}
                  </a>
                )}
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
