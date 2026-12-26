import { FramedCard } from '../../ui/layout/FramedCard';
// The release this server runs, from /v1/meta, so anyone can tell which
// version they are on without asking an operator.
import { useMeta } from '../../api/hooks';

const RELEASES = 'https://github.com/angler-ai/the-runbook-app/releases';

export function AboutSection() {
  const meta = useMeta();
  const version = meta.data?.version;

  return (
    <FramedCard title="About" bodyClassName="grid gap-4 p-4 text-sm wrap-anywhere">
      {meta.isError ? (
        <p className="text-sm text-fg-muted">The server's version couldn't be loaded.</p>
      ) : !version ? (
        <p className="text-sm text-fg-muted">Loading…</p>
      ) : (
        <p className="text-sm text-fg">
          The Runbook <span className="font-mono">{version}</span>
          {' · '}
          <a
            className="text-accent underline-offset-2 underline"
            href={`${RELEASES}/tag/v${version}`}
            target="_blank"
            rel="noreferrer"
          >
            Release notes
          </a>
        </p>
      )}
    </FramedCard>
  );
}
