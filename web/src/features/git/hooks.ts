import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import { queryKeys } from '../../api/query-keys';

interface StatusPage {
  proposal_cursor?: string;
  detached_cursor?: string;
}

export async function getGitStatus(project: string, page: StatusPage = {}, signal?: AbortSignal) {
  const { data } = await api.GET('/v1/projects/{p}/git/status', {
    params: { path: { p: project }, query: page },
    signal,
    cache: 'no-store',
  });
  return data!;
}

export function useGitStatus(project: string, page: StatusPage = {}, enabled = true) {
  return useQuery({
    queryKey: [...queryKeys.gitStatus(project), page],
    queryFn: ({ signal }) => getGitStatus(project, page, signal),
    enabled,
  });
}
