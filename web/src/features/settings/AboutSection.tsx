// The release this server runs, from /v1/meta, so anyone can tell which
// version they are on without asking an operator.
import { useMeta } from '../../api/hooks';

const RELEASES = 'https://github.com/angler-ai/the-runbook-app/releases';

const EDITIONS: Record<string, string> = {
  self_hosted: 'Self-hosted',
  cloudflare: 'Cloudflare',
};

export function AboutSection() {
  const meta = useMeta();
  const version = meta.data?.version;
  const edition = meta.data?.edition;

  return (
    <section aria-labelledby="about-heading" className="grid gap-1">
      <h2 id="about-heading" className="text-base font-semibold text-fg">
        About
      </h2>
      {meta.isError ? (
        <p className="text-sm text-fg-muted">The server's version couldn't be loaded.</p>
      ) : !version ? (
        <p className="text-sm text-fg-muted">Loading…</p>
      ) : (
        <p className="text-sm text-fg">
          The Runbook <span className="font-mono">{version}</span>
          {edition ? (
            <span className="text-fg-muted"> · {EDITIONS[edition] ?? edition}</span>
          ) : null}
          {' · '}
          <a
            className="text-accent underline-offset-2 hover:underline"
            href={`${RELEASES}/tag/v${version}`}
            target="_blank"
            rel="noreferrer"
          >
            Release notes
          </a>
        </p>
      )}
    </section>
  );
}
