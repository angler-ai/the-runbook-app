import { api, type Schemas } from '../../api/client';

export const publishKeys = {
  policy: (project: string) => ['projects', project, 'publish-policy'],
  proposals: (project: string) => ['projects', project, 'publish-proposals'],
  detail: (project: string, proposal: string) => [...publishKeys.proposals(project), proposal],
};

export const publishApi = {
  async policy(p: string) {
    const result = await api.GET('/v1/projects/{p}/publish-policy', { params: { path: { p } } });
    return { policy: result.data!, etag: result.response.headers.get('etag') };
  },
  async updatePolicy(
    p: string,
    etag: string,
    mode: Schemas['AgentPublish'],
    independentReview?: boolean,
  ) {
    const result = await api.PUT('/v1/projects/{p}/publish-policy', {
      params: { path: { p }, header: { 'If-Match': etag } },
      body: { agent_publish: mode, independent_review: independentReview },
    });
    return { policy: result.data!, etag: result.response.headers.get('etag') };
  },
  async proposals(
    p: string,
    status: Schemas['PublishProposalStatus'] | undefined,
    cursor?: string,
  ) {
    const result = await api.GET('/v1/projects/{p}/publish-proposals', {
      params: { path: { p }, query: { status, cursor } },
    });
    return result.data!;
  },
  async proposal(p: string, proposal: string) {
    const result = await api.GET('/v1/projects/{p}/publish-proposals/{proposal}', {
      params: { path: { p, proposal } },
    });
    return result.data!;
  },
  async decide(
    p: string,
    proposal: string,
    action: 'approve' | 'reject',
    digest: string,
    key: string,
  ) {
    const params = { path: { p, proposal }, header: { 'Idempotency-Key': key } };
    const body = { review_digest: digest };
    const result =
      action === 'approve'
        ? await api.POST('/v1/projects/{p}/publish-proposals/{proposal}/approve', { params, body })
        : await api.POST('/v1/projects/{p}/publish-proposals/{proposal}/reject', { params, body });
    return result.data!;
  },
};

export const reachLabels: Record<Schemas['PublishClassification'], string> = {
  non_widening: 'Non-widening',
  widening: 'Widening',
  destructive: 'Destructive',
  unknown: 'Unknown',
};
