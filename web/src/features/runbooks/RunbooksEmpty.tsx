// UI-1: the first-runbook empty state. Two ways in, side by side: build it
// here (UI-4: blank or from a template, in the builder) and the exact words
// to give an AI agent that has The Runbook's skill
// (skills/therunbook/references/authoring.md).
import { Bot, FilePlus2 } from 'lucide-react';
import { NewRunbookForm } from '../builder/NewRunbookForm';
import { AgentSetupSteps } from './AgentSetup';

export function RunbooksEmpty({
  projectId,
  projectRef,
  projectTitle,
  canWrite,
  origin = window.location.origin,
}: {
  projectId: string;
  projectRef: string;
  projectTitle: string;
  canWrite: boolean;
  origin?: string;
}) {
  return (
    <section
      aria-labelledby="runbooks-empty-title"
      className="rounded-lg border border-border bg-surface"
    >
      <div className="border-b border-border px-6 py-6">
        <p className="font-mono text-[10px] font-medium tracking-[0.12em] text-fg-muted uppercase">
          {projectTitle}
        </p>
        <h2 id="runbooks-empty-title" className="mt-1.5 text-md font-semibold text-fg">
          No runbooks yet
        </h2>
        <p className="mt-1 max-w-xl text-sm text-fg-muted">
          A runbook is a procedure your agents and people run the same way every time: a post-deploy
          check, an incident drill, a customer handover. Start one of two ways.
        </p>
      </div>
      <div className="grid md:grid-cols-2 md:divide-x md:divide-border">
        <div className="grid content-start gap-4 p-6">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-fg">
            <FilePlus2 className="size-4 text-accent" aria-hidden="true" />
            Build it here
          </h3>
          {canWrite ? (
            <NewRunbookForm projectId={projectId} projectRef={projectRef} origin={origin} />
          ) : (
            <p className="text-sm text-fg-muted">
              Your token cannot create runbooks. Sign in with one that has runbooks:write, or ask a
              project editor.
            </p>
          )}
        </div>
        <div className="grid min-w-0 content-start gap-4 border-t border-border p-6 md:border-t-0">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-fg">
            <Bot className="size-4 text-accent" aria-hidden="true" />
            Create with your AI agent
          </h3>
          <AgentSetupSteps origin={origin} project={projectRef} />
        </div>
      </div>
    </section>
  );
}
