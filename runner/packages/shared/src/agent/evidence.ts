import type { components } from '../core-client.ts';

export const EXCERPT_MAX_BYTES = 8191;

export function clipUtf8(text: string, limit: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= limit) return text;
  let end = limit;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

/** Models write call references many ways ("call-2", "2", "#2", "[call 2]"); all name the same recorded call. */
export function evidenceReference(id: string): string {
  const match = /^\[?\s*(?:call)?[\s_#:-]*(\d+)\s*\]?$/i.exec(id.trim());
  return match ? `call ${Number(match[1])}` : id;
}

/** The report's transcript evidence: the output excerpt and the transcript link (moved from the worker). */
export function transcriptEvidence(coreUrl: string, project: string, step: string, excerpt: string,
  policy: components['schemas']['StepEvidencePolicy'] | null | undefined) {
  const url = `${coreUrl.replace(/\/$/, '')}/runner/agents/${encodeURIComponent(project)}/transcripts/${encodeURIComponent(step)}`;
  const allowed = (kind: string) => !policy?.accepted || policy.accepted.includes(kind);
  return {
    logs: allowed('log') && excerpt ? [clipUtf8(excerpt, EXCERPT_MAX_BYTES)] : [],
    // The core refuses evidence links that are not https.
    evidence: allowed('link') && url.startsWith('https://') ? [url] : [],
  };
}
