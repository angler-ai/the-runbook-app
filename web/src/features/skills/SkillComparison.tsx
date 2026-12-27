import { useState } from 'react';
import { DiffView } from '../../ui/lists';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '../../ui/primitives/select';
import { useSkillDetail } from './hooks';

function asText(content: string | null | undefined) {
  if (content === null) return null;
  if (content === undefined) return '';
  try {
    const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
    if (bytes.includes(0)) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function SkillComparison({ project, hashes }: { project?: string; hashes: string[] }) {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState<string>();
  const [to, setTo] = useState<string>();
  const a = from ?? hashes[1],
    b = to ?? hashes[0];
  const left = useSkillDetail(project, open ? a : undefined);
  const right = useSkillDetail(project, open ? b : undefined);
  if (hashes.length < 2) return null;
  const files = (data: typeof left.data) => new Map(data?.files?.map((file) => [file.path, file]));
  const before = files(left.data),
    after = files(right.data);
  const paths = Array.from(new Set([...before.keys(), ...after.keys()]))
    .sort()
    .filter(
      (p) =>
        before.get(p)?.sha256 !== after.get(p)?.sha256 ||
        before.get(p)?.content !== after.get(p)?.content,
    );
  return (
    <details
      className="mb-3 rounded-lg border border-edge p-3 text-sm"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">Compare skill versions</summary>
      <div className="my-3 grid gap-2 sm:grid-cols-2">
        {[a, b].map((hash, i) => (
          <Select key={i} value={hash} onValueChange={i ? setTo : setFrom}>
            <SelectTrigger aria-label={i ? 'Compare to' : 'Compare from'}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {hashes.map((h) => (
                <SelectItem key={h} value={h}>
                  <span title={h}>{h.slice(0, 12)}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ))}
      </div>
      {left.isError || right.isError ? (
        <p role="alert">Could not read both skill versions.</p>
      ) : !left.data || !right.data ? (
        <p role="status">Loading files…</p>
      ) : !paths.length ? (
        <p>No file changes.</p>
      ) : (
        paths.map((path) => {
          const old = asText(before.get(path)?.content),
            next = asText(after.get(path)?.content);
          return (
            <section key={path} className="mb-3">
              <h4 className="font-mono wrap-anywhere">
                {!before.has(path) ? 'Added' : !after.has(path) ? 'Removed' : 'Changed'} · {path}
              </h4>
              {old === null || next === null ? (
                <p>
                  Binary file · {before.get(path)?.size ?? 0} → {after.get(path)?.size ?? 0} bytes
                </p>
              ) : (
                <DiffView before={old} after={next} />
              )}
            </section>
          );
        })
      )}
    </details>
  );
}
