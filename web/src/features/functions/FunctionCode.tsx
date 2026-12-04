import { lazy, Suspense } from 'react';
import type MonacoFunction from './MonacoFunction';
import type { ComponentProps } from 'react';

const Editor = lazy(() => import('./MonacoFunction'));

export function FunctionCode(props: ComponentProps<typeof MonacoFunction>) {
  return (
    <Suspense fallback={<p role="status">Loading code editor…</p>}>
      <Editor {...props} />
    </Suspense>
  );
}
