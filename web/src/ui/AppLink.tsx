import { createContext, useContext, type ComponentProps, type MouseEvent } from 'react';

/** Opens an app path without loading the page again. The shell provides it. */
export const AppNavigation = createContext<((path: string) => void) | null>(null);

/**
 * A link to another page of this app. A plain click uses the router; a click
 * for a new tab or window, to another site, or outside the shell stays with the
 * browser.
 */
export function AppLink({ href, children, ...props }: ComponentProps<'a'> & { href: string }) {
  const follow = useContext(AppNavigation);
  function onClick(event: MouseEvent<HTMLAnchorElement>) {
    if (!follow || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const url = new URL(href, location.href);
    if (url.origin !== location.origin) return;
    event.preventDefault();
    follow(url.pathname + url.search + url.hash);
  }
  return (
    <a {...props} href={href} onClick={onClick}>
      {children}
    </a>
  );
}
