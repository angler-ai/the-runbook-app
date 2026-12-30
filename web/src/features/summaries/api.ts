import { api, type Schemas } from '../../api/client';

/** Only what the subject's kind needs: the server refuses anything else. */
export type SummarySubject = Schemas['SummarySubject'];
const path = '/v1/orgs/{org}/summaries';

export async function savedSummary(org: string, subject: SummarySubject, signal: AbortSignal) {
  const { filters, ...page } = subject;
  const { data } = await api.GET(path, {
    params: { path: { org }, query: { ...page, ...filters } },
    signal,
  });
  return data!;
}
export async function summarize(
  org: string,
  subject: SummarySubject,
  refresh: boolean,
  signal: AbortSignal,
) {
  const { data } = await api.POST(path, {
    params: { path: { org } },
    body: { subject, refresh },
    signal,
  });
  return data!;
}
