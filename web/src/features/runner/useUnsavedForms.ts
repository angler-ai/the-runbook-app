import { useBlocker } from '@tanstack/react-router';
import { useLayoutEffect, useRef, useState } from 'react';

// A page can have several independently saved forms. Ask only once when leaving it.
export function useUnsavedForms() {
  const [checks] = useState(() => new Set<() => boolean>());
  const dirty = () => Array.from(checks).some((check) => check());
  useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname && dirty() && !window.confirm('Discard unsaved changes?'),
    enableBeforeUnload: dirty,
  });
  return checks;
}

export function useFormDraft(checks?: ReturnType<typeof useUnsavedForms>) {
  const ref = useRef<HTMLFieldSetElement>(null);
  const editing = useRef(false);
  const baseline = useRef('');
  function snapshot() {
    const data = new FormData(ref.current!.form!);
    // The tool picker filters its visible checkboxes. Compare the actual selection instead.
    data.delete('connection-tools');
    return JSON.stringify([...data]);
  }
  // Let async choices settle until the first edit. Read the live controls on exit so
  // undoing a change and adding/removing host rows both work for uncontrolled fields.
  useLayoutEffect(() => {
    if (!checks) return;
    if (!editing.current) baseline.current = snapshot();
    const dirty = () => editing.current && snapshot() !== baseline.current;
    checks.add(dirty);
    return () => {
      checks.delete(dirty);
    };
  });
  function edit() {
    editing.current = true;
  }
  return {
    fields: {
      ref,
      onChangeCapture: edit,
      onClickCapture: (event: React.MouseEvent) => {
        if ((event.target as Element).closest('button')) edit();
      },
    },
    saved: () => {
      editing.current = false;
    },
  };
}
