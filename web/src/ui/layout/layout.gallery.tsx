import { FramedCard } from './FramedCard';
import { DataTable } from '../lists/DataTable';
import { StepBar, StatusPill } from '../status';
import { defineGallery } from '../../gallery/registry';
import { Button } from '../primitives/button';
import { AppShell, SearchTrigger } from './AppShell';
import { EmptyState } from './EmptyState';
import { ErrorState } from './ErrorState';
import { PageHeader } from './PageHeader';
import { SidebarNav, type SidebarNavItem } from './SidebarNav';
import { Skeleton } from './Skeleton';
import { SplitPane } from './SplitPane';
import { BrandMark } from './BrandMark';
import { Breadcrumbs } from './Breadcrumbs';
import type { ReactNode } from 'react';
import {
  Activity,
  BookOpen,
  ChevronsUpDown,
  House,
  Inbox,
  Sparkles,
  Database,
  Webhook,
} from 'lucide-react';

const navItems: SidebarNavItem[] = [
  { id: 'home', label: 'Home', href: '#home', icon: House },
  { id: 'tasks', label: 'Inbox', href: '#tasks', icon: Inbox, count: 3 },
  { group: 'Run', id: 'executions', label: 'Runs', href: '#executions', icon: Activity },
  {
    group: 'Run',
    id: 'runbooks',
    label: 'Runbooks',
    href: '#runbooks',
    icon: BookOpen,
    active: true,
  },
  { group: 'Build', id: 'skills', label: 'Skills', href: '#skills', icon: Sparkles },
  { group: 'Build', id: 'memory', label: 'Memory', href: '#memory', icon: Database },
  { group: 'Build', id: 'webhooks', label: 'Webhooks', href: '#webhooks', icon: Webhook },
];

function GallerySidebar({ search }: { search: ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3 font-semibold">
        <BrandMark className="size-7" />
        Platform Ops
        <ChevronsUpDown className="ml-auto size-4 text-fg-muted" aria-hidden />
      </div>
      <div className="flex-1 overflow-y-auto px-2.5 pt-3">
        {search}
        <SidebarNav className="mt-2.5" items={navItems} ariaLabel="Gallery navigation" />
      </div>
      <div className="flex h-[52px] shrink-0 items-center gap-2.5 border-t border-border px-4">
        <span className="flex size-6 items-center justify-center rounded-full bg-accent-subtle text-xs font-medium text-accent-strong">
          AK
        </span>
        Alex Kim
      </div>
    </div>
  );
}

export default [
  defineGallery({
    id: 'layout-framed-card',
    group: 'Layout',
    title: 'FramedCard',
    examples: [
      {
        name: 'Runs with progress and numeric alignment',
        render: () => (
          <FramedCard
            title="Running now"
            bodyClassName="ring-0 shadow-none"
            count={2}
            action={<a href="#layout-framed-card">All runs</a>}
          >
            <DataTable
              label="Running now"
              searchable={false}
              columns={['Run', 'Progress', 'Status', 'Time']}
              numericColumns={['Time']}
              unsortable={['Run', 'Progress', 'Status', 'Time']}
              rows={[
                {
                  id: 'deploy',
                  cells: [
                    'Production release',
                    <StepBar
                      className="max-sm:w-14"
                      label="One done, one waiting, two pending"
                      steps={['done', 'waiting', 'pending', 'pending']}
                    />,
                    <StatusPill status="waiting" />,
                    '24m',
                  ],
                },
                {
                  id: 'health',
                  cells: [
                    'Health check',
                    <StepBar
                      className="max-sm:w-14"
                      label="One running, one pending"
                      steps={['running', 'pending']}
                    />,
                    <StatusPill status="running" />,
                    '3m',
                  ],
                },
              ]}
            />
          </FramedCard>
        ),
      },
    ],
  }),
  defineGallery({
    id: 'layout-app-shell',
    group: 'Layout',
    title: 'AppShell',
    examples: [
      {
        name: 'Full app shell',
        render: () => (
          <div className="flex h-[520px] flex-col overflow-hidden rounded-lg border border-border">
            <AppShell
              className="h-full min-h-0 [&_aside]:h-full"
              sidebar={(search) => <GallerySidebar search={search} />}
              breadcrumbs={
                <Breadcrumbs
                  items={[{ label: 'Platform Ops', href: '#' }, { label: 'Runbooks' }]}
                />
              }
              onSearchClick={() => {}}
            >
              <div className="space-y-4">
                <PageHeader
                  eyebrow="Platform Ops"
                  title="Runbooks"
                  count="10"
                  description="Checks and procedures your agents and people run, with how each last went."
                  actions={<Button size="sm">New runbook</Button>}
                />
                <p className="text-xs text-fg-muted">Canvas content goes here.</p>
              </div>
            </AppShell>
          </div>
        ),
      },
    ],
  }),
  defineGallery({
    id: 'layout-sidebar-nav',
    group: 'Layout',
    title: 'SidebarNav',
    examples: [
      {
        name: 'Navigation with counts',
        render: () => (
          <div className="h-[540px] w-(--rb-sidebar-width) overflow-hidden rounded-lg border border-border bg-sidebar">
            <GallerySidebar search={<SearchTrigger />} />
          </div>
        ),
      },
    ],
  }),
  defineGallery({
    id: 'layout-page-header',
    group: 'Layout',
    title: 'PageHeader',
    examples: [
      {
        name: 'Header with actions and breadcrumbs',
        render: () => (
          <PageHeader
            breadcrumbs={
              <Breadcrumbs
                items={[
                  { label: 'core-infra', href: '#' },
                  { label: 'Runbooks', href: '#' },
                  { label: 'Database maintenance' },
                ]}
              />
            }
            title="Database maintenance"
            status={<StatusPill status="waiting" />}
            description="Perform primary failover and read-replica reindexing."
            actions={
              <>
                <Button variant="secondary" size="sm">
                  History
                </Button>
                <Button size="sm">Start run</Button>
              </>
            }
          />
        ),
      },
    ],
  }),
  defineGallery({
    id: 'layout-split-pane',
    group: 'Layout',
    title: 'SplitPane',
    examples: [
      {
        name: 'Two-column split',
        render: () => (
          <div className="h-64">
            <SplitPane
              left={
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-fg">Outline</h4>
                  <p className="text-xs text-fg-muted">Left pane: step list</p>
                </div>
              }
              right={
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-fg">Step detail</h4>
                  <p className="text-xs text-fg-muted">Right pane: checklist and outputs</p>
                </div>
              }
            />
          </div>
        ),
      },
    ],
  }),
  defineGallery({
    id: 'layout-empty-state',
    group: 'Layout',
    title: 'EmptyState',
    examples: [
      {
        name: 'No executions',
        render: () => (
          <EmptyState
            icon={Inbox}
            title="No executions yet"
            description="Start a runbook to see active and completed executions here."
            action={<Button size="sm">Start your first run</Button>}
          />
        ),
      },
    ],
  }),
  defineGallery({
    id: 'layout-skeleton',
    group: 'Layout',
    title: 'Skeleton',
    examples: [
      {
        name: 'Content skeletons',
        render: () => (
          <div className="space-y-3 max-w-sm">
            <Skeleton className="h-6 w-3/4" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
            <div className="flex gap-2 pt-2">
              <Skeleton className="h-8 w-20" />
              <Skeleton className="h-8 w-24" />
            </div>
          </div>
        ),
      },
    ],
  }),
  defineGallery({
    id: 'layout-error-state',
    group: 'Layout',
    title: 'ErrorState',
    examples: [
      {
        name: 'Problem error with code and requestId',
        render: () => (
          <ErrorState
            title="Failed to start execution"
            message="The provided inputs failed schema validation."
            code="execution.inputs_invalid"
            requestId="req_01HX4A7B8C9D"
            onRetry={() => {}}
          />
        ),
      },
      {
        name: 'Minimal error',
        render: () => <ErrorState message="Could not connect to server." />,
      },
    ],
  }),
];
