// Links from the Anthropic runner's pages to where its agents, environments
// and sessions can be watched: the Claude Console (Claude API), or the Google
// Cloud console, which opens it for Claude on Google Cloud.
import { useId } from 'react';
import { ExternalLink } from 'lucide-react';
import { textLink } from './runnerForms';

export interface ConsoleProvider {
  type: string;
  project_id?: string | null;
  workspace_id?: string | null;
}

const CONSOLE = 'https://platform.claude.com';

/** The provider's named workspace in the Claude Console; never "default". */
function workspaceUrl(provider: ConsoleProvider) {
  return provider.workspace_id
    ? `${CONSOLE}/workspaces/${encodeURIComponent(provider.workspace_id)}`
    : undefined;
}

/**
 * A Managed Agents session's trace in the Claude Console, for a Claude API
 * provider with a known workspace. Claude on Google Cloud opens the Console
 * only through the Google Cloud console, so it gets no direct link.
 */
export function consoleSessionUrl(provider: ConsoleProvider, sessionId: string) {
  if (provider.type !== 'anthropic-api') return undefined;
  const workspace = workspaceUrl(provider);
  return workspace ? `${workspace}/sessions/${encodeURIComponent(sessionId)}` : undefined;
}

interface ConsoleTarget {
  href: string;
  label: string;
  help?: string;
}

/**
 * Claude API: the Claude Console, at the provider's workspace when it has
 * one (a Claude API provider stores none today, so the Console's home).
 * Claude on Google Cloud: the project in the
 * Google Cloud console. There is no documented deep link to its Claude page,
 * and only `roles/claude.admin` can open the Claude Console from there.
 */
export function consoleTarget(provider: ConsoleProvider): ConsoleTarget | undefined {
  if (provider.type === 'anthropic-api')
    return { href: workspaceUrl(provider) ?? `${CONSOLE}/`, label: 'Open Claude Console' };
  if (provider.type === 'anthropic-google-cloud')
    return {
      href: provider.project_id
        ? `https://console.cloud.google.com/home/dashboard?project=${encodeURIComponent(provider.project_id)}`
        : 'https://console.cloud.google.com/',
      label: 'Open Google Cloud console',
      help: 'In the Google Cloud console, go to Agent Platform › Models › Claude Platform, choose Anthropic managed, then Open Claude Console. Only roles/claude.admin can open the Claude Console.',
    };
  return undefined;
}

/** One link per Anthropic platform among the providers. */
export function ConsoleLinks({
  providers,
  className = '',
}: {
  providers: readonly ConsoleProvider[];
  className?: string;
}) {
  const targets = [
    ...new Map(
      providers.flatMap((provider) => {
        const target = consoleTarget(provider);
        return target ? [[target.href, target] as const] : [];
      }),
    ).values(),
  ];
  if (!targets.length) return null;
  return (
    <div className={'grid gap-2 ' + className}>
      {targets.map((target) => (
        <ConsoleLink key={target.href} target={target} />
      ))}
    </div>
  );
}

function ConsoleLink({ target }: { target: ConsoleTarget }) {
  const help = useId();
  return (
    <div className="grid gap-1">
      <a
        className={textLink + ' inline-flex w-fit items-center gap-1 text-sm'}
        href={target.href}
        target="_blank"
        rel="noreferrer"
        title={target.help}
        aria-describedby={target.help ? help : undefined}
      >
        {target.label}
        <ExternalLink className="size-3.5" aria-hidden />
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
      {target.help && (
        <p id={help} className="text-xs text-fg-muted">
          {target.help}
        </p>
      )}
    </div>
  );
}
