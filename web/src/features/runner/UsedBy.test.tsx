import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { UsedBy } from './UsedBy';

afterEach(cleanup);

test.each(['0.5.2', undefined, '0.6.0'])(
  'checks usage only with runner support on %s',
  (version) => {
    const client = new QueryClient();
    const path = '/providers/sample';
    const status = {
      status: 'online' as const,
      install_id: 'installation',
      groups: [],
      runners: [],
      version,
    };
    client.setQueryData(['runner-proxy', status.install_id, path + '?used_by=true'], {
      names: ['Operations'],
      hidden: 0,
    });
    client.setDefaultOptions({ queries: { staleTime: Infinity } });
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      render(
        <QueryClientProvider client={client}>
          <UsedBy status={status} path={path} />
        </QueryClientProvider>,
      );
      if (version === '0.6.0') expect(screen.getByText('Operations')).toBeVisible();
      else expect(screen.getByText(/Upgrade the runner to 0.6.0/)).toBeVisible();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  },
);
