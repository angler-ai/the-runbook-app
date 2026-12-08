import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { textLink } from '../runner/runnerForms';

/** A link to a library function, at a pinned version when one is known. */
export function FunctionLink({
  project,
  name,
  version,
  children,
}: {
  /** The project slug (or id) for the route. */
  project: string;
  name: string;
  version?: number;
  children: ReactNode;
}) {
  return (
    <Link
      className={textLink}
      to="/p/$project/functions/$function"
      params={{ project, function: name }}
      search={{ version }}
    >
      {children}
    </Link>
  );
}
