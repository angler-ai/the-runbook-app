import { useEffect, useRef } from 'react';
import * as monaco from 'monaco-editor/editor/editor.api.js';
import 'monaco-editor/languages/definitions/python/register.js';
import 'monaco-editor/languages/definitions/typescript/register.js';
import 'monaco-editor/features/register.all.js';
import { configureMonacoWorker, prefersDark } from '../editor/monacoSetup';
import { minimalChange } from '../editor/textChange';
import { registerPythonLanguage } from './pythonLanguage';
import type { Issue } from './api';
import type { Language } from './contract';

type Props = {
  source: string;
  original?: string;
  language: Language;
  readOnly?: boolean;
  onChange?: (value: string) => void;
  onSave?: () => void;
  diagnostics?: Issue[];
  /** Fill the parent's height instead of using the standard editor height. */
  fill?: boolean;
};

export default function MonacoFunction(props: Props) {
  const { source, original, language, diagnostics, readOnly, fill } = props;
  const host = useRef<HTMLDivElement>(null);
  const models = useRef<{
    modified: monaco.editor.ITextModel;
    original?: monaco.editor.ITextModel;
  }>(null);
  const codeEditor = useRef<monaco.editor.IStandaloneCodeEditor>(null);
  const latest = useRef(props);
  const syncing = useRef(false);
  const diff = original !== undefined;
  useEffect(() => {
    latest.current = props;
  });

  useEffect(() => {
    if (!host.current) return;
    configureMonacoWorker();
    registerPythonLanguage();
    const theme = () => (prefersDark() ? 'vs-dark' : 'vs');
    const options = {
      theme: theme(),
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize: 13,
      ariaLabel: 'Function code',
    };
    const current = latest.current;
    const modified = monaco.editor.createModel(current.source, current.language);
    const before = diff
      ? monaco.editor.createModel(current.original ?? '', current.language)
      : undefined;
    models.current = { modified, original: before };
    const editor = before
      ? monaco.editor.createDiffEditor(host.current, {
          ...options,
          readOnly: true,
          renderSideBySide: true,
        })
      : monaco.editor.create(host.current, {
          ...options,
          model: modified,
          readOnly: current.readOnly,
        });
    if (before && 'getModifiedEditor' in editor) {
      editor.setModel({ original: before, modified });
      editor.getOriginalEditor().updateOptions({ ariaLabel: 'Original function source' });
      editor.getModifiedEditor().updateOptions({ ariaLabel: 'Proposed function source' });
    }
    if (!('getModifiedEditor' in editor)) {
      codeEditor.current = editor;
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () =>
        latest.current.onSave?.(),
      );
    }
    const change = modified.onDidChangeContent(() => {
      if (!syncing.current) latest.current.onChange?.(modified.getValue());
    });
    const updateTheme = () => monaco.editor.setTheme(theme());
    const observer = new MutationObserver(updateTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    media?.addEventListener('change', updateTheme);
    return () => {
      observer.disconnect();
      media?.removeEventListener('change', updateTheme);
      change.dispose();
      editor.dispose();
      modified.dispose();
      before?.dispose();
      models.current = null;
      codeEditor.current = null;
    };
  }, [diff]);

  useEffect(() => {
    const model = models.current?.modified;
    if (!model) return;
    monaco.editor.setModelLanguage(model, language);
    const before = models.current?.original;
    if (before) {
      monaco.editor.setModelLanguage(before, language);
      if (before.getValue() !== original) before.setValue(original ?? '');
    }
    codeEditor.current?.updateOptions({ readOnly });
    const change = minimalChange(model.getValue(), source);
    if (change) {
      const from = model.getPositionAt(change.start);
      const to = model.getPositionAt(change.end);
      syncing.current = true;
      try {
        model.pushEditOperations(
          [],
          [
            {
              range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
              text: change.text,
            },
          ],
          () => null,
        );
      } finally {
        syncing.current = false;
      }
    }
    monaco.editor.setModelMarkers(
      model,
      'runbook-function-validator',
      (diagnostics ?? []).flatMap((issue) => {
        const line = issue.line ?? 0;
        if (line < 1 || line > model.getLineCount()) return [];
        const max = model.getLineMaxColumn(line);
        const column = Math.min(max, Math.max(issue.column ?? 1, 1));
        return [
          {
            startLineNumber: line,
            endLineNumber: line,
            startColumn: column,
            endColumn: Math.min(max, column + 1),
            message: issue.message ?? issue.code,
            code: issue.code,
            severity: monaco.MarkerSeverity.Error,
          },
        ];
      }),
    );
  }, [diagnostics, diff, language, original, readOnly, source]);

  return (
    <div
      data-testid={diff ? 'function-diff' : 'function-editor'}
      ref={host}
      className={fill ? 'absolute inset-0' : 'h-[min(56vh,560px)] min-h-64 min-w-0'}
    />
  );
}
