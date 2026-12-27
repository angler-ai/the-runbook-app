type Entry = { seq: number | string; claim_id?: string | null; entry: unknown };
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
function content(value: unknown) {
  const text = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '');
  const body = <pre className="whitespace-pre-wrap wrap-anywhere text-sm">{text}</pre>;
  return text.length > 800 ? (
    <details>
      <summary>{text.slice(0, 100)}… Show full entry</summary>
      {body}
    </details>
  ) : (
    body
  );
}
export function TranscriptTurns({ entries }: { entries: Entry[] }) {
  const groups: Entry[][] = [];
  for (const item of entries) {
    const last = groups.at(-1);
    if (!last || last[0]?.claim_id !== item.claim_id || record(item.entry).role === 'model')
      groups.push([item]);
    else last.push(item);
  }
  let turn = 0;
  return (
    <div className="grid min-w-0 gap-3">
      {groups.map((group) => (
        <section
          key={group[0]!.seq}
          className="grid min-w-0 gap-3 rounded-lg border border-edge p-4 wrap-anywhere"
        >
          <h3 className="font-medium">
            {record(group[0]!.entry).role === 'model' ? 'Turn ' + ++turn : 'Context'}
          </h3>
          {!group[0]!.claim_id && <p className="text-xs text-fg-muted">Unattributed to a lease</p>}
          {group.map(({ seq, entry }) => {
            const { role, value } = record(entry);
            const data = record(value);
            if (role === 'tool') {
              const result = record(data.result);
              const failed = !!(
                result.error ||
                data.error ||
                result.ok === false ||
                result.isError ||
                data.is_error ||
                result.status === 'failed'
              );
              const output =
                result.error ?? data.error ?? result.text ?? result.message ?? data.result;
              const preview = (typeof output === 'string' ? output : (JSON.stringify(output) ?? ''))
                .replace(/\s+/g, ' ')
                .trim();
              return (
                <details key={seq}>
                  <summary>
                    {typeof data.tool === 'string' ? data.tool : 'Tool'}
                    {failed && ' · Failed'}
                    {typeof data.duration_ms === 'number' ? ' · ' + data.duration_ms + ' ms' : ''}
                    {preview && ' · ' + preview.slice(0, 120) + (preview.length > 120 ? '…' : '')}
                  </summary>
                  {content(data.result ?? value)}
                </details>
              );
            }
            const parts =
              role === 'model' && Array.isArray(data.content) ? data.content : undefined;
            return (
              <div key={seq}>
                {typeof role === 'string' && <p className="text-xs text-fg-muted">{role}</p>}
                {parts
                  ? parts.map((part, i) => <div key={i}>{content(record(part).text ?? part)}</div>)
                  : content(value ?? entry)}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
