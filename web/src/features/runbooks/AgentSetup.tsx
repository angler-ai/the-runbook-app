// How to get an AI agent writing runbooks: connect it over MCP, give it the
// therunbook skill, then paste a first prompt. The steps per client follow
// site/src/content/docs/agents/; keep the two in step.
import { Check, Copy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../ui/primitives/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/primitives/tabs';

const DOCS = 'https://docs.therunbook.app/agents';
const SKILL_ZIP =
  'https://github.com/angler-ai/the-runbook-app/releases/latest/download/therunbook-skill.zip';

/** The commands and the prompt an agent needs. */
export function agentInstructions(origin: string, project: string) {
  const mcp = `${origin}/mcp`;
  return {
    mcp,
    claudeCode: `claude mcp add --transport http runbook ${mcp}`,
    codex: [`codex mcp add runbook --url ${mcp}`, 'codex mcp login runbook'].join('\n'),
    cursor: JSON.stringify({ mcpServers: { runbook: { url: mcp } } }, null, 2),
    skill: 'npx skills add angler-ai/the-runbook-app',
    cli: [
      'curl -fsSL https://github.com/angler-ai/the-runbook-app/releases/latest/download/install.sh | sh',
      `runbook login ${origin}`,
      'runbook skill install --therunbook',
    ].join('\n'),
    prompt: [
      `Help me create a runbook in The Runbook project "${project}".`,
      'First ask me what it should do, who or what does each step, and where a person must approve.',
      'Then follow the therunbook skill: write the YAML, validate it and save it as a draft.',
      'Do not publish it. Tell me the draft revision so I can review it.',
    ].join('\n'),
  };
}

function CopyBlock({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const failed = () => toast.error('Could not copy; select the text instead.');
  return (
    <div className="relative min-w-0">
      <pre
        aria-label={label}
        className="rounded-md border border-border bg-surface-raised p-3 pr-12 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap text-fg"
      >
        {text}
      </pre>
      <button
        type="button"
        aria-label={`Copy ${label}`}
        className="absolute top-0 right-0 inline-flex size-11 items-center justify-center rounded-md text-fg-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-accent sm:top-1 sm:right-1 sm:size-8"
        onClick={() => {
          const write = navigator.clipboard?.writeText(text);
          if (!write) {
            failed();
            return;
          }
          void write.then(() => {
            setCopied(true);
            toast.success('Copied');
            setTimeout(() => setCopied(false), 1500);
          }, failed);
        }}
      >
        {copied ? <Check className="size-3.5 text-mint-text" /> : <Copy className="size-3.5" />}
      </button>
    </div>
  );
}

function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <li className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3">
      <span
        aria-hidden="true"
        className="flex size-6 items-center justify-center rounded-full bg-accent-subtle text-xs font-medium text-accent-strong"
      >
        {number}
      </span>
      <div className="grid min-w-0 gap-2">
        <p className="text-base leading-6 font-medium text-fg">{title}</p>
        {children}
      </div>
    </li>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-sm text-fg-muted">{children}</p>;
}

function DocLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="text-accent hover:underline" href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

const APPROVE = 'Sign in and approve the access it asks for.';

export function AgentSetupSteps({
  project,
  origin = window.location.origin,
}: {
  project: string;
  origin?: string;
}) {
  const text = agentInstructions(origin, project);
  const skillCommand = (
    <>
      <CopyBlock label="Skill command" text={text.skill} />
      <Note>Run it in a terminal. It needs Node.js.</Note>
    </>
  );
  const clients: { id: string; label: string; connect: ReactNode; skill: ReactNode }[] = [
    {
      id: 'claude-code',
      label: 'Claude Code',
      connect: (
        <>
          <CopyBlock label="Connect command" text={text.claudeCode} />
          <Note>Then run /mcp in Claude Code and choose Authenticate. {APPROVE}</Note>
        </>
      ),
      skill: skillCommand,
    },
    {
      id: 'claude',
      label: 'Claude app',
      connect: (
        <>
          <Note>
            In Claude, open Settings → Connectors, choose Add custom connector and paste this URL.
            Choose Connect. {APPROVE}
          </Note>
          <CopyBlock label="Connector URL" text={text.mcp} />
        </>
      ),
      skill: (
        <Note>
          Download <DocLink href={SKILL_ZIP}>therunbook-skill.zip</DocLink>. In Settings →
          Capabilities → Skills, choose Upload skill and pick the zip.
        </Note>
      ),
    },
    {
      id: 'codex',
      label: 'Codex',
      connect: (
        <>
          <CopyBlock label="Connect commands" text={text.codex} />
          <Note>{APPROVE}</Note>
        </>
      ),
      skill: skillCommand,
    },
    {
      id: 'cursor',
      label: 'Cursor',
      connect: (
        <>
          <Note>Add this to ~/.cursor/mcp.json, next to any servers you already have.</Note>
          <CopyBlock label="Cursor configuration" text={text.cursor} />
          <Note>Then connect it from Cursor’s MCP settings. {APPROVE}</Note>
        </>
      ),
      skill: skillCommand,
    },
    {
      id: 'other',
      label: 'Other',
      connect: (
        <>
          <Note>
            Add this URL as a remote MCP server (Streamable HTTP, OAuth). {APPROVE} For ChatGPT, see{' '}
            <DocLink href={`${DOCS}/chat-apps/`}>Claude and ChatGPT</DocLink>.
          </Note>
          <CopyBlock label="MCP server URL" text={text.mcp} />
        </>
      ),
      skill: skillCommand,
    },
  ];
  return (
    <Tabs defaultValue="claude-code" className="min-w-0">
      <TabsList aria-label="Your agent" className="gap-2.5 sm:gap-[22px]">
        {clients.map(({ id, label }) => (
          <TabsTrigger key={id} value={id}>
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
      {clients.map(({ id, connect, skill }) => (
        <TabsContent key={id} value={id}>
          <ol className="grid gap-5">
            <Step number={1} title="Connect it to The Runbook">
              {connect}
            </Step>
            <Step number={2} title="Install the skill">
              {skill}
            </Step>
            <Step number={3} title="Paste this prompt to get started">
              <CopyBlock label="Prompt" text={text.prompt} />
            </Step>
          </ol>
          {id !== 'claude' && (
            <details className="mt-5 text-sm">
              <summary className="cursor-pointer text-fg-muted hover:text-fg">
                Use the command line instead of MCP
              </summary>
              <div className="mt-2 grid gap-2">
                <Note>These replace steps 1 and 2 for Claude Code, Codex and Cursor.</Note>
                <CopyBlock label="CLI commands" text={text.cli} />
              </div>
            </details>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}

export function AgentSetupDialog({
  open,
  onOpenChange,
  project,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  project: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Create with your agent</DialogTitle>
          <DialogDescription>
            Your agent writes the runbook and saves a draft. You review and publish it here.
          </DialogDescription>
        </DialogHeader>
        <AgentSetupSteps project={project} />
      </DialogContent>
    </Dialog>
  );
}
