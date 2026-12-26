import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Menu, PanelLeftClose, PanelLeftOpen, Search } from 'lucide-react';
import { cn } from '../primitives/cn';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '../primitives/sheet';

export interface AppShellProps {
  /** A render function places the single search trigger below the project on desktop. */
  sidebar: ReactNode | ((search: ReactNode) => ReactNode);
  /** From `lg` up, what a collapsed sidebar leaves: a narrow rail of icons. */
  rail?: ReactNode;
  /** Breadcrumb slot in the header. */
  breadcrumbs?: ReactNode;
  /** Custom ⌘K trigger component or button. */
  searchTrigger?: ReactNode;
  /** Click handler for the default ⌘K search button. */
  onSearchClick?: () => void;
  /** Additional actions on the right side of the header. */
  topBarActions?: ReactNode;
  /** Bottom action slot anchored at <= 640px. */
  bottomAction?: ReactNode;
  /** Main canvas content. */
  children: ReactNode;
  className?: string;
}

const COLLAPSED_KEY = 'rb.sidebar-collapsed';

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

// Keep one mounted palette (and one hotkey listener) across both layouts.
const drawerQuery = '(width < 64rem)';
function subscribeDrawer(change: () => void) {
  const query = window.matchMedia(drawerQuery);
  query.addEventListener('change', change);
  return () => query.removeEventListener('change', change);
}
function usesDrawer() {
  return window.matchMedia(drawerQuery).matches;
}

export function SearchTrigger({
  onClick,
  className,
}: {
  onClick?: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-slot="command-palette-trigger"
      className={cn(
        'inline-flex size-11 items-center justify-center gap-2 rounded-md text-base text-fg-muted transition-colors hover:bg-hover hover:text-fg sm:size-[34px] lg:w-full lg:border lg:border-edge lg:bg-surface lg:px-2.5 lg:shadow-card lg:hover:bg-hover',
        className,
      )}
      aria-label="Search ⌘K (open command palette)"
    >
      <Search className="size-4 shrink-0" aria-hidden="true" />
      <span className="hidden lg:inline">Search</span>
      <kbd className="ml-auto hidden font-sans text-xs lg:inline">⌘K</kbd>
    </button>
  );
}

export function AppShell({
  sidebar,
  rail,
  breadcrumbs,
  searchTrigger,
  onSearchClick,
  topBarActions,
  bottomAction,
  children,
  className,
}: AppShellProps) {
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const sidebarId = useId();
  const drawer = useSyncExternalStore(subscribeDrawer, usesDrawer);
  const showRail = Boolean(rail && collapsed);
  const search = searchTrigger ?? <SearchTrigger onClick={onSearchClick} />;
  const inSidebar = typeof sidebar === 'function' && !drawer && !showRail;
  const renderSidebar = (trigger: ReactNode) =>
    typeof sidebar === 'function' ? sidebar(trigger) : sidebar;

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {
      // Not remembered; the toggle still works for this page.
    }
  }, [collapsed]);

  return (
    <div
      data-slot="app-shell"
      className={cn('flex min-h-dvh min-w-0 bg-canvas text-fg', className)}
    >
      {/* Desktop sidebar */}
      <aside
        id={sidebarId}
        data-slot="app-shell-sidebar"
        className={cn(
          'sticky top-0 z-20 self-start hidden h-dvh w-(--rb-sidebar-width) shrink-0 flex-col overflow-y-auto border-r border-border bg-sidebar',
          showRail ? 'lg:hidden' : 'lg:flex',
        )}
      >
        {!showRail && renderSidebar(inSidebar ? search : null)}
      </aside>
      {/* Collapsed, from lg up: the rail keeps the navigation one click away. */}
      {showRail ? (
        <aside
          data-slot="app-shell-rail"
          aria-label="Navigation"
          className="sticky top-0 z-20 self-start hidden h-dvh w-14 shrink-0 flex-col overflow-y-auto border-r border-border bg-sidebar lg:flex"
        >
          {rail}
        </aside>
      ) : null}

      {/* Mobile drawer (below lg) */}
      <Sheet open={mobileDrawerOpen} onOpenChange={setMobileDrawerOpen}>
        <SheetContent
          side="left"
          className="w-[264px] max-w-[85%] gap-0 bg-sidebar p-0 lg:hidden max-sm:[&>button:last-child]:top-1.5"
          // Following a link navigates (client-side, so nothing reloads): the
          // drawer must not stay open over the new page (U20).
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest('a[href]')) {
              setMobileDrawerOpen(false);
            }
          }}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>Navigation Menu</SheetTitle>
          </SheetHeader>
          <div className="flex h-full flex-col overflow-y-auto">{renderSidebar(null)}</div>
        </SheetContent>
      </Sheet>

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          data-slot="app-shell-topbar"
          className="sticky top-0 z-10 flex h-(--rb-header-height) items-center justify-between gap-2 border-b border-border bg-canvas px-4 lg:px-7"
        >
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              className="-ml-1.5 inline-flex size-11 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg sm:size-9 lg:hidden"
              onClick={() => setMobileDrawerOpen(true)}
              aria-label="Open navigation menu"
            >
              <Menu className="size-4" aria-hidden="true" />
            </button>
            {rail && (
              <button
                type="button"
                data-slot="sidebar-collapse-toggle"
                className="-ml-1.5 hidden size-8 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg lg:inline-flex"
                onClick={() => setCollapsed((value) => !value)}
                aria-label={collapsed ? 'Show sidebar' : 'Hide sidebar'}
                aria-controls={sidebarId}
                aria-expanded={!collapsed}
              >
                {collapsed ? (
                  <PanelLeftOpen className="size-4" aria-hidden="true" />
                ) : (
                  <PanelLeftClose className="size-4" aria-hidden="true" />
                )}
              </button>
            )}
            <div data-slot="app-shell-breadcrumbs" className="min-w-0 truncate text-base">
              {breadcrumbs}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            {!inSidebar && search}
            {topBarActions}
          </div>
        </header>

        <main
          data-slot="app-shell-content"
          className={cn(
            'min-w-0 flex-1 px-4 py-5 sm:px-6 lg:px-7 lg:py-[26px]',
            bottomAction && 'pb-24 sm:pb-6',
          )}
        >
          {children}
        </main>

        {bottomAction && (
          <div
            data-slot="app-shell-bottom-action"
            className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-surface p-3 shadow-card sm:hidden"
          >
            {bottomAction}
          </div>
        )}
      </div>
    </div>
  );
}
