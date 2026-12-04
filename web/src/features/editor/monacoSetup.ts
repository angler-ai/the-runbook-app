import type * as monaco from 'monaco-editor/editor/editor.api.js';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';

const workers = new Map<string, () => Worker>();

export function configureMonacoWorker() {
  (globalThis as { MonacoEnvironment?: monaco.Environment }).MonacoEnvironment = {
    getWorker: (_moduleId, label) => workers.get(label)?.() ?? new EditorWorker(),
  };
}

export function registerMonacoWorker(label: string, create: () => Worker) {
  workers.set(label, create);
  configureMonacoWorker();
}

export function prefersDark(): boolean {
  const theme = document.documentElement.dataset.theme;
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}
