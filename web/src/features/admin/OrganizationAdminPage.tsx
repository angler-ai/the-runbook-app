import { Sparkles } from 'lucide-react';
import { AssistantSettingsTab } from '../assistant/AssistantSettingsTab';
import { AgentActions } from './AgentActions';
import { OrganizationAudit, type AuditFilters } from './OrganizationAudit';
import { Offboarding } from './Offboarding';
import { StatusPill } from '../../ui/status/StatusPill';
import { FramedCard } from '../../ui/layout/FramedCard';
import { GitPublishPolicy } from '../git/GitPublishPolicy';
import { useRunnerStatus } from '../runner/api';
import { SetupCard } from '../runner/presentation';
import { useEffect, useRef, useMemo, useState } from 'react';
import { AnalyticsTab } from '../analytics/AnalyticsTab';
import { canReadAnalytics } from '../analytics/api';
import type { AnalyticsSearch } from '../analytics/filters';
import { PageHeader } from '../../ui/layout/PageHeader';
import { Button } from '../../ui/primitives/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/primitives/tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../ui/primitives/select';
import { useMe, useProjects } from '../../api/hooks';
import { useOrgContext } from '../context/OrgContext';
import { useDirectoryNames } from '../context/names';
import { formatRelativeTime } from '../../lib/format';
import {
  friendlyAdminError,
  useAddTeamMember,
  useInvitations,
  useOrganizationUsers,
  useRemoveTeamMember,
  useRevokeInvitation,
  useGitSyncTokens,
  useRevokeToken,
  useServiceTokens,
  useTeamMembers,
  useTeams,
  useUpdateOrganizationUser,
  type DirectoryUserView,
  type TeamView,
} from './hooks';
import { InviteMemberDialog } from './InviteMemberDialog';
import { CreateTeamDialog } from './CreateTeamDialog';
import { ServiceTokenTrigger, tokenProject, useTokenCatalogs } from './ServiceTokenTrigger';
import { CreateServiceTokenDialog } from './CreateServiceTokenDialog';
import { CreateGitSyncTokenDialog } from './CreateGitSyncTokenDialog';
import {
  ChartColumn,
  FolderKanban,
  Key,
  Lock,
  Mail,
  MessageSquare,
  Plus,
  ScrollText,
  Server,
  Shield,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { OrgSlackApps } from './OrgSlackApps';
import { OrgProjectsTab } from './OrgProjectsTab';
import { OrgRunnersTab } from './OrgRunnersTab';
import { OrgSecurityTab } from '../mfa/OrgSecurityTab';
import { useMySecurity, useResetMemberMfa } from '../mfa/hooks';
import { TokenReplacementBadge } from '../settings/TokenReplacementBadge';
import { OPERATOR_RESET_HINT, securityCodeMessage } from '../mfa/messages';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { toast } from 'sonner';
import { ApiError } from '../../api/client';

type AdminAction = {
  title: string;
  description: string;
  label: string;
  destructive?: boolean;
  run: () => Promise<unknown>;
};

type SettingsSearch = AnalyticsSearch & { tab?: string; audit?: AuditFilters; member?: string };
export function OrganizationAdminPage({
  search,
  onChange,
}: {
  search?: SettingsSearch;
  onChange?: (next: SettingsSearch) => void;
}) {
  const me = useMe();
  const { org } = useOrgContext();
  const { nameOf } = useDirectoryNames();

  const [localTab, setLocalTab] = useState('members');
  const analytics = canReadAnalytics(me.data);
  const selected = search?.tab ?? localTab;
  const hasProjectAdminScope = Boolean(me.data?.credential.scopes?.includes('project:admin'));
  const runner = useRunnerStatus(me.data?.org.id);
  // Task 16c: the Runners tab, once a runner has joined (a group exists).
  const runnerStatus =
    runner.data && runner.data.status !== 'none' && runner.data.groups.length > 0
      ? runner.data
      : undefined;
  // Only the tabs shown below. Another one, such as from an old link, opens
  // Members. Runners waits for its first answer, so its link doesn't flash Members.
  const tab = [
    'members',
    'projects',
    'assistant',
    ...(runnerStatus || runner.isLoading ? ['runners'] : []),
    ...(hasProjectAdminScope ? ['slack-apps'] : []),
    'teams',
    'tokens',
    'security',
    ...(me.data?.credential.kind === 'session' ? ['audit'] : []),
    ...(analytics ? ['analytics'] : []),
  ].includes(selected)
    ? selected
    : 'members';
  const analyticsTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (tab === 'analytics')
      analyticsTrigger.current?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [tab, me.isLoading]);
  const setTab = (tab: string) => (onChange ? onChange({ tab }) : setLocalTab(tab));
  const [inviteOpen, setInviteOpen] = useState(false);
  const [createTeamOpen, setCreateTeamOpen] = useState(false);
  const [createTokenOpen, setCreateTokenOpen] = useState(false);
  const [localMember, setLocalMember] = useState<string>();
  const managed = search?.member ?? localMember;
  const setManaged = (member?: string) =>
    onChange ? onChange({ tab: 'members', member }) : setLocalMember(member);
  const [action, setAction] = useState<AdminAction>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function confirm(action: AdminAction) {
    setPending(true);
    setError('');
    try {
      await action.run();
      setAction(undefined);
    } catch (problem) {
      setError(friendlyAdminError(problem));
    } finally {
      setPending(false);
    }
  }
  const [resetTarget, setResetTarget] = useState<DirectoryUserView | null>(null);

  const orgId = org?.id;
  const projects = useProjects(orgId);
  function projectName(id: string) {
    return (
      <span key={id} title={id}>
        {projects.data?.find((p) => p.id === id)?.title || id}
      </span>
    );
  }
  function projectNames(ids?: string[] | null) {
    return ids?.map((id, i) => (
      <span key={id}>
        {i ? ', ' : ''}
        {projectName(id)}
      </span>
    ));
  }
  const isOwnerOrAdmin = me.data?.org.role === 'owner' || me.data?.org.role === 'admin';
  const isOwner = me.data?.org.role === 'owner';
  const runnerAdmin = Boolean(me.data?.credential.scopes?.includes('runner:admin'));
  const resetMfaMutation = useResetMemberMfa(orgId);

  async function resetMfa(user: DirectoryUserView) {
    try {
      await resetMfaMutation.mutateAsync(user.id);
      toast.success(
        `${user.name}'s second factors were reset. They set up a new one next time they sign in.`,
      );
    } catch (err) {
      const code = err instanceof ApiError ? err.code : null;
      toast.error(
        code === 'auth.mfa_step_up'
          ? 'Confirm it is you with a second factor, then reset again.'
          : code === 'resource.not_found'
            ? `${user.name} has no sign-in identity to reset.`
            : code === 'auth.mfa_operator_reset_required'
              ? `${user.name} also belongs to another organization or shares a sign-in, so an owner cannot reset them. ${OPERATOR_RESET_HINT}`
              : ((code && securityCodeMessage(code)) ??
                'The second factors could not be reset. Try again.'),
      );
    }
  }
  const hasTokensManageScope = Boolean(me.data?.credential.scopes?.includes('tokens:manage'));

  // Data queries
  const usersQuery = useOrganizationUsers(orgId, { enabled: hasProjectAdminScope });
  const invitationsQuery = useInvitations(orgId, { enabled: hasProjectAdminScope });
  const teamsQuery = useTeams(orgId, { enabled: hasProjectAdminScope });
  const serviceTokensQuery = useServiceTokens({ enabled: hasTokensManageScope });
  const gitSyncTokensQuery = useGitSyncTokens({ enabled: hasTokensManageScope });
  const [createGitSyncTokenOpen, setCreateGitSyncTokenOpen] = useState(false);

  // Mutations
  const updateUserMutation = useUpdateOrganizationUser(orgId);
  const revokeInvitationMutation = useRevokeInvitation(orgId);
  const revokeTokenMutation = useRevokeToken();
  function revokeToken(token: { id: string; name: string }) {
    setAction({
      title: `Revoke ${token.name}?`,
      label: 'Revoke',
      description: 'Automations using this token will no longer be able to authenticate with it.',
      run: () => revokeTokenMutation.mutateAsync(token.id),
    });
  }

  const users = usersQuery.data ?? [];
  const invitations = (invitationsQuery.data ?? []).filter((i) => i.state === 'pending');
  const teams = teamsQuery.data ?? [];
  const serviceTokens = serviceTokensQuery.data ?? [];
  const tokenCatalogs = useTokenCatalogs(
    tab === 'tokens' &&
      hasTokensManageScope &&
      me.data?.credential.scopes?.includes('runbooks:read')
      ? serviceTokens
      : [],
  );
  const gitSyncTokens = gitSyncTokensQuery.data ?? [];
  // A service token needs issuance proof whenever the organization requires
  // MFA for any role. Token managers are owners or admins, whom every
  // required setting covers, so their own requirement says whether it is on.
  const serviceTokensNeedProof = useMySecurity(hasTokensManageScope).data?.mfa_required === true;

  if (me.isLoading) {
    return (
      <div className="w-full">
        <PageHeader
          title="Organization settings"
          description={`Manage access and credentials for ${org?.title ?? 'the organization'}.`}
        />
        <div className="mt-8 flex justify-center py-12 text-sm text-fg-muted">
          Loading organization details…
        </div>
      </div>
    );
  }

  if (!isOwnerOrAdmin) {
    return (
      <div className="w-full">
        <PageHeader
          title="Organization settings"
          description="Manage members, teams, and service tokens."
        />
        <div
          role="region"
          aria-label="Access restricted"
          className="rounded-lg border border-border bg-surface p-8 text-center"
        >
          <Shield className="mx-auto size-10 text-fg-muted" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-fg">Ask an organization admin</h2>
          <p className="mt-1 text-sm text-fg-muted">
            Managing organization members, invitations, teams, and service tokens requires an
            organization owner or administrator role.
          </p>
        </div>
      </div>
    );
  }

  const confirmation = action && (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) {
          setAction(undefined);
          setError('');
        }
      }}
      title={action.title}
      description={action.description}
      confirmLabel={action.label}
      destructive={action.destructive ?? true}
      pending={pending}
      error={error}
      onConfirm={() => void confirm(action)}
    />
  );
  if (managed) {
    const user = users.find((u) => u.id === managed);
    return (
      <div className="min-w-0 space-y-5">
        <Button variant="secondary" onClick={() => setManaged()}>
          Back to members
        </Button>
        {orgId &&
        user &&
        (isOwner || user.role !== 'owner') &&
        me.data?.credential.kind === 'session' ? (
          <Offboarding
            key={user.id}
            org={orgId}
            user={user}
            users={users}
            owner={isOwner}
            projects={projects.data ?? []}
            self={user.id === me.data.user?.id}
            changeActive={() =>
              updateUserMutation.mutateAsync({ userId: user.id, active: !user.active })
            }
            confirm={setAction}
          />
        ) : (
          <p role="status">{usersQuery.isPending ? 'Loading member…' : 'Member unavailable'}</p>
        )}
        {confirmation}
      </div>
    );
  }
  return (
    <div className="w-full">
      <PageHeader
        title="Organization settings"
        description={`Manage access and credentials for ${org?.title ?? 'the organization'}.`}
      />

      {runner.data?.status === 'none' && (
        <div className="mb-6">
          <SetupCard admin={isOwnerOrAdmin} />
        </div>
      )}
      <Tabs value={tab} onValueChange={setTab} className="gap-6">
        <TabsList className="mb-1 flex-wrap gap-x-3.5 gap-y-0">
          <TabsTrigger value="members" className="gap-2">
            <Users className="size-4" />
            <span>Members & Invitations</span>
            <span className="rounded border border-border px-1.5 py-0.5 text-xs tabular-nums text-fg-muted">
              {users.length}
            </span>
          </TabsTrigger>
          <TabsTrigger value="projects" className="gap-2">
            <FolderKanban className="size-4" />
            <span>Projects</span>
          </TabsTrigger>
          {hasProjectAdminScope && (
            <TabsTrigger value="slack-apps" className="gap-2">
              <MessageSquare className="size-4" />
              <span>Slack apps</span>
            </TabsTrigger>
          )}
          {runnerStatus ? (
            <TabsTrigger value="runners" className="gap-2">
              <Server className="size-4" />
              <span>Runners</span>
            </TabsTrigger>
          ) : null}
          <TabsTrigger value="assistant" className="gap-2">
            <Sparkles className="size-4" aria-hidden />
            Assistant
          </TabsTrigger>
          {analytics && (
            <TabsTrigger ref={analyticsTrigger} value="analytics" className="gap-2">
              <ChartColumn className="size-4" />
              Analytics
            </TabsTrigger>
          )}
          <TabsTrigger value="teams" className="gap-2">
            <Shield className="size-4" />
            <span>Teams</span>
            <span className="rounded border border-border px-1.5 py-0.5 text-xs tabular-nums text-fg-muted">
              {teams.length}
            </span>
          </TabsTrigger>
          <TabsTrigger value="tokens" className="gap-2">
            <Key className="size-4" />
            <span>Service Tokens</span>
            <span className="rounded border border-border px-1.5 py-0.5 text-xs tabular-nums text-fg-muted">
              {serviceTokens.length}
            </span>
          </TabsTrigger>
          <TabsTrigger value="security" className="gap-2">
            <Lock className="size-4" />
            <span>Security</span>
          </TabsTrigger>
          {me.data?.credential.kind === 'session' && (
            <TabsTrigger value="audit" className="gap-2">
              <ScrollText className="size-4" />
              <span>Audit log</span>
            </TabsTrigger>
          )}
        </TabsList>
        {hasProjectAdminScope && orgId && (
          <TabsContent value="slack-apps" className="pt-3">
            <OrgSlackApps org={orgId} projects={projects.data ?? []} />
          </TabsContent>
        )}
        {orgId && me.data?.credential.kind === 'session' && (
          <TabsContent value="audit">
            <OrganizationAudit
              org={orgId}
              canReadApps={hasProjectAdminScope}
              teams={teams}
              users={users}
              projects={projects.data ?? []}
              filters={search?.audit ?? {}}
              change={(audit) => onChange?.({ tab: 'audit', audit })}
            />
          </TabsContent>
        )}

        {orgId && (
          <TabsContent value="assistant" className="pt-3">
            <AssistantSettingsTab key={orgId} org={orgId} />
          </TabsContent>
        )}
        {analytics && me.data && (
          <TabsContent value="analytics" className="pt-3">
            <AnalyticsTab
              org={me.data.org.id}
              search={search ?? {}}
              onChange={(next) => onChange?.({ ...next, tab: 'analytics' })}
            />
          </TabsContent>
        )}

        {/* Members & Invitations Tab */}
        <TabsContent value="members" className="grid gap-8">
          {!hasProjectAdminScope ? (
            <div
              role="status"
              className="rounded-lg bg-surface p-4 text-sm shadow-card ring-1 ring-edge"
            >
              <h3 className="font-semibold text-fg">
                Sign in with email or Google to manage organization settings
              </h3>
              <p className="mt-1 text-fg-muted">
                You are currently signed in with a personal access token. Managing organization
                settings requires signing in with email or Google.
              </p>
            </div>
          ) : (
            <>
              {/* Members section */}
              <FramedCard
                title="Members"
                action={
                  <Button onClick={() => setInviteOpen(true)} className="gap-1.5">
                    <Mail className="size-3.5" />
                    <span>Invite member</span>
                  </Button>
                }
              >
                <p className="px-4 py-3 text-sm text-fg-muted">
                  Users who belong to {org?.title ?? 'the organization'}.
                </p>
                <div className="min-w-0 overflow-x-auto">
                  <table role="table" aria-label="Members" className="console-table">
                    <thead role="rowgroup">
                      <tr role="row" className="border-b border-border text-fg-muted">
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          User
                        </th>
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Role
                        </th>
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Status
                        </th>
                        <th
                          role="columnheader"
                          scope="col"
                          className="px-4 py-2.5 font-semibold text-right"
                        >
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody role="rowgroup">
                      {users.map((user) => (
                        <tr role="row" key={user.id} className="transition-colors">
                          <td role="cell" data-label="User" className="px-4 py-3">
                            <div className="flex flex-col">
                              <span className="font-medium text-fg">{user.name}</span>
                              <span className="font-mono text-2xs text-fg-muted">{user.id}</span>
                            </div>
                          </td>
                          <td role="cell" data-label="Role" className="px-4 py-3">
                            <span className="inline-flex rounded border border-border px-2 py-0.5 text-xs whitespace-nowrap capitalize text-fg">
                              {user.role}
                            </span>
                          </td>
                          <td role="cell" data-label="Status" className="px-4 py-3">
                            <StatusPill
                              status={user.active ? 'succeeded' : 'paused'}
                              label={user.active ? 'Active' : 'Deactivated'}
                            />
                          </td>
                          <td role="cell" data-label="Actions" className="px-4 py-3 text-right">
                            <div className="flex flex-wrap justify-end gap-2">
                              {isOwner && user.id !== me.data?.user?.id ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={resetMfaMutation.isPending}
                                  aria-label={`Reset MFA for ${user.name}`}
                                  onClick={() => setResetTarget(user)}
                                >
                                  Reset MFA
                                </Button>
                              ) : null}
                              {me.data?.credential.kind === 'session' &&
                                (isOwner || user.role !== 'owner') && (
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    aria-label={`Manage ${user.name}`}
                                    onClick={() => setManaged(user.id)}
                                  >
                                    Manage
                                  </Button>
                                )}
                              {user.id !== me.data?.user?.id &&
                              (isOwner || user.role !== 'owner') ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={updateUserMutation.isPending}
                                  onClick={() =>
                                    setAction({
                                      title: `${user.active ? 'Deactivate' : 'Reactivate'} ${user.name}?`,
                                      label: user.active ? 'Deactivate' : 'Reactivate',
                                      destructive: user.active,
                                      description: user.active
                                        ? 'This member will lose access immediately. Their tokens, sessions and outstanding invitations will be revoked. Memberships and assignments remain.'
                                        : 'This member will regain access with their existing permissions.',
                                      run: () =>
                                        updateUserMutation.mutateAsync({
                                          userId: user.id,
                                          active: !user.active,
                                        }),
                                    })
                                  }
                                >
                                  {user.active ? 'Deactivate' : 'Reactivate'}
                                </Button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      ))}
                      {users.length === 0 ? (
                        <tr role="row">
                          <td
                            role="cell"
                            colSpan={4}
                            className="px-4 py-6 text-center text-fg-muted"
                          >
                            No members found.
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </FramedCard>

              {/* Pending Invitations section */}
              <FramedCard title="Pending invitations">
                <p className="px-4 py-3 text-sm text-fg-muted">
                  Invitations sent by email awaiting redemption.
                </p>
                <div className="min-w-0 overflow-x-auto">
                  <table role="table" aria-label="Pending invitations" className="console-table">
                    <thead role="rowgroup">
                      <tr role="row" className="border-b border-border text-fg-muted">
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Email
                        </th>
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Role
                        </th>
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Project grants
                        </th>
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Expires
                        </th>
                        <th
                          role="columnheader"
                          scope="col"
                          className="px-4 py-2.5 font-semibold text-right"
                        >
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody role="rowgroup">
                      {invitations.map((inv) => (
                        <tr role="row" key={inv.id} className="transition-colors">
                          <td
                            role="cell"
                            data-label="Email"
                            className="px-4 py-3 font-medium text-fg"
                          >
                            {inv.email}
                          </td>
                          <td role="cell" data-label="Role" className="px-4 py-3">
                            <span className="inline-flex rounded border border-border px-2 py-0.5 text-xs whitespace-nowrap capitalize text-fg">
                              {inv.role}
                            </span>
                          </td>
                          <td role="cell" data-label="Project grants" className="px-4 py-3">
                            {inv.projects.length > 0 ? (
                              <div className="flex flex-wrap gap-1">
                                {inv.projects.map((g) => (
                                  <span
                                    key={g.project}
                                    className="rounded bg-surface px-1.5 py-0.5 text-2xs text-fg-muted font-mono"
                                  >
                                    {projectName(g.project)} ({g.role})
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="text-fg-muted">—</span>
                            )}
                          </td>
                          <td role="cell" data-label="Expires" className="px-4 py-3 text-fg-muted">
                            {formatRelativeTime(inv.expires_at_ms)}
                          </td>
                          <td role="cell" data-label="Actions" className="px-4 py-3 text-right">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={revokeInvitationMutation.isPending}
                              onClick={() =>
                                setAction({
                                  title: `Revoke the invitation for ${inv.email}?`,
                                  label: 'Revoke',
                                  description:
                                    'The recipient will no longer be able to join with this invitation.',
                                  run: () => revokeInvitationMutation.mutateAsync(inv.id),
                                })
                              }
                              aria-label={`Revoke invitation for ${inv.email}`}
                            >
                              Revoke
                            </Button>
                          </td>
                        </tr>
                      ))}
                      {invitations.length === 0 ? (
                        <tr role="row">
                          <td
                            role="cell"
                            colSpan={5}
                            className="px-4 py-6 text-center text-fg-muted"
                          >
                            No pending invitations.
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </FramedCard>
            </>
          )}
        </TabsContent>

        {/* Teams Tab */}
        <TabsContent value="teams" className="grid gap-6">
          <FramedCard
            title="Teams"
            action={
              hasProjectAdminScope ? (
                <Button onClick={() => setCreateTeamOpen(true)} className="gap-1.5">
                  <Plus className="size-3.5" />
                  <span>New team</span>
                </Button>
              ) : null
            }
          >
            <p className="px-4 py-3 text-sm text-fg-muted">
              Group members into operational and review teams.
            </p>
            {!hasProjectAdminScope ? (
              <div
                role="status"
                className="rounded-lg bg-surface p-4 text-sm shadow-card ring-1 ring-edge"
              >
                <h3 className="font-semibold text-fg">
                  Sign in with email or Google to manage organization settings
                </h3>
                <p className="mt-1 text-fg-muted">
                  You are currently signed in with a personal access token. Managing organization
                  settings requires signing in with email or Google.
                </p>
              </div>
            ) : (
              <table role="table" className="console-table" aria-label="Teams">
                <thead role="rowgroup">
                  <tr role="row">
                    <th role="columnheader" scope="col">
                      Team
                    </th>
                    <th role="columnheader" scope="col">
                      Members
                    </th>
                    <th role="columnheader" scope="col" className="text-right">
                      Add member
                    </th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {teams.map((team) => (
                    <TeamRow
                      key={team.id}
                      team={team}
                      setAction={setAction}
                      orgId={orgId}
                      allUsers={users}
                      nameOf={nameOf}
                    />
                  ))}
                  {teams.length === 0 && (
                    <tr role="row">
                      <td role="cell" colSpan={3} className="text-center text-fg-muted">
                        No teams created yet. Click &ldquo;New team&rdquo; to create your first
                        team.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </FramedCard>
        </TabsContent>

        <TabsContent value="security" className="grid gap-4">
          {orgId && (
            <AgentActions
              key={`agent-actions-${orgId}`}
              org={orgId}
              canChange={
                isOwner &&
                me.data?.credential.kind === 'session' &&
                me.data.credential.actor_kind === 'human'
              }
            />
          )}
          {isOwner && <OrgSecurityTab orgId={orgId} isOwner={isOwner} />}
          {isOwner && orgId && me.data?.credential.kind === 'session' ? (
            <GitPublishPolicy key={orgId} org={orgId} />
          ) : null}
        </TabsContent>

        {runnerStatus ? (
          <TabsContent value="runners">
            <OrgRunnersTab
              status={runnerStatus}
              canEdit={isOwnerOrAdmin && runnerAdmin}
              refreshing={runner.isFetching}
            />
          </TabsContent>
        ) : null}
        <TabsContent value="projects">
          <OrgProjectsTab canEdit={isOwnerOrAdmin && hasProjectAdminScope} />
        </TabsContent>

        {/* Service Tokens Tab */}
        <TabsContent value="tokens" className="grid gap-4">
          <FramedCard
            title="Service tokens"
            action={
              hasTokensManageScope && (
                <Button onClick={() => setCreateTokenOpen(true)} className="gap-1.5">
                  <Plus className="size-3.5" />
                  <span>New service token</span>
                </Button>
              )
            }
          >
            <p className="px-4 py-3 text-sm text-fg-muted">
              Project-scoped credentials for automation, CI/CD, and scripts.
            </p>
            {!hasTokensManageScope ? (
              <div
                role="status"
                className="rounded-lg bg-surface p-4 text-sm shadow-card ring-1 ring-edge"
              >
                <h3 className="font-semibold text-fg">
                  Sign in with email or Google to manage service tokens
                </h3>
                <p className="mt-1 text-fg-muted">
                  You are currently signed in with a personal access token. Managing service tokens
                  requires signing in with email or Google.
                </p>
              </div>
            ) : (
              <div className="min-w-0 overflow-x-auto">
                <table role="table" aria-label="Service tokens" className="console-table">
                  <thead role="rowgroup">
                    <tr role="row" className="border-b border-border text-fg-muted">
                      <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                        Name
                      </th>
                      <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                        Project
                      </th>
                      <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                        Role
                      </th>
                      <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                        Trigger
                      </th>
                      <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                        Scopes
                      </th>
                      <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                        Last used
                      </th>
                      <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                        Expires
                      </th>
                      <th
                        role="columnheader"
                        scope="col"
                        className="px-4 py-2.5 font-semibold text-right"
                      >
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup">
                    {serviceTokens.map((token) => (
                      <tr role="row" key={token.id} className="transition-colors">
                        <td role="cell" data-label="Name" className="px-4 py-3 font-medium text-fg">
                          <div className="flex flex-col md:min-w-36">
                            <span>{token.name}</span>
                            <span className="font-mono text-2xs text-fg-muted">{token.id}</span>
                            {serviceTokensNeedProof && token.fresh_mfa_at_issue !== true ? (
                              <TokenReplacementBadge guidance="Create a new service token here (you will confirm it is you), move the pipeline to it, then revoke this one." />
                            ) : null}
                          </div>
                        </td>
                        <td role="cell" data-label="Project" className="px-4 py-3 text-fg">
                          <span className="wrap-normal">
                            {token.project_id
                              ? projectName(token.project_id)
                              : (projectNames(token.projects) ?? 'All projects')}
                          </span>
                        </td>
                        <td role="cell" data-label="Role" className="px-4 py-3">
                          <span className="inline-flex rounded border border-border px-2 py-0.5 text-xs whitespace-nowrap capitalize text-fg">
                            {token.role ?? 'default'}
                          </span>
                        </td>
                        <td role="cell" data-label="Trigger" className="px-4 py-3 text-fg-muted">
                          {token.trigger ? (
                            <ServiceTokenTrigger
                              binding={token.trigger}
                              projectId={tokenProject(token)}
                              catalog={tokenCatalogs.get(tokenProject(token) ?? '')}
                            />
                          ) : (
                            'No trigger restriction'
                          )}
                        </td>
                        <td role="cell" data-label="Scopes" className="px-4 py-3">
                          <div className="flex flex-wrap gap-1 max-w-xs">
                            {token.scopes.map((s) => (
                              <span
                                key={s}
                                className="rounded bg-surface px-1 py-0.5 font-mono text-2xs text-fg-muted"
                              >
                                {s}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td role="cell" data-label="Last used" className="px-4 py-3 text-fg-muted">
                          {token.last_used_at_ms
                            ? formatRelativeTime(token.last_used_at_ms)
                            : 'Never'}
                        </td>
                        <td role="cell" data-label="Expires" className="px-4 py-3 text-fg-muted">
                          {token.expires_at_ms ? formatRelativeTime(token.expires_at_ms) : 'Never'}
                        </td>
                        <td role="cell" data-label="Actions" className="px-4 py-3 text-right">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={revokeTokenMutation.isPending}
                            onClick={() => revokeToken(token)}
                            aria-label={`Revoke ${token.name}`}
                          >
                            Revoke
                          </Button>
                        </td>
                      </tr>
                    ))}
                    {serviceTokens.length === 0 ? (
                      <tr role="row">
                        <td role="cell" colSpan={8} className="px-4 py-6 text-center text-fg-muted">
                          No service tokens configured.
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            )}
          </FramedCard>

          {hasTokensManageScope ? (
            <>
              <FramedCard
                title="Git sync tokens"
                action={
                  <Button
                    onClick={() => setCreateGitSyncTokenOpen(true)}

                    className="gap-1.5"
                  >
                    <Plus className="size-3.5" />
                    <span>New Git sync token</span>
                  </Button>
                }
              >
                <p className="px-4 py-3 text-sm text-fg-muted">
                  Read-only credentials for mirroring published runbooks to Git. They cannot publish
                  or change anything.
                </p>
                <div className="min-w-0 overflow-x-auto">
                  <table role="table" aria-label="Git sync tokens" className="console-table">
                    <thead role="rowgroup">
                      <tr role="row" className="border-b border-border text-fg-muted">
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Name
                        </th>
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Coverage
                        </th>
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Last used
                        </th>
                        <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                          Expires
                        </th>
                        <th
                          role="columnheader"
                          scope="col"
                          className="px-4 py-2.5 font-semibold text-right"
                        >
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody role="rowgroup">
                      {gitSyncTokens.map((token) => (
                        <tr role="row" key={token.id} className="transition-colors">
                          <td
                            role="cell"
                            data-label="Name"
                            className="px-4 py-3 font-medium text-fg"
                          >
                            <div className="flex flex-col">
                              <span>{token.name}</span>
                              <span className="font-mono text-2xs text-fg-muted">{token.id}</span>
                            </div>
                          </td>
                          <td role="cell" data-label="Coverage" className="px-4 py-3 text-fg">
                            {token.all_projects
                              ? 'All projects'
                              : (projectNames(token.projects) ?? 'No projects')}
                          </td>
                          <td
                            role="cell"
                            data-label="Last used"
                            className="px-4 py-3 text-fg-muted"
                          >
                            {token.last_used_at_ms
                              ? formatRelativeTime(token.last_used_at_ms)
                              : 'Never'}
                          </td>
                          <td role="cell" data-label="Expires" className="px-4 py-3 text-fg-muted">
                            {token.expires_at_ms
                              ? formatRelativeTime(token.expires_at_ms)
                              : 'Never'}
                          </td>
                          <td role="cell" data-label="Actions" className="px-4 py-3 text-right">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={revokeTokenMutation.isPending}
                              onClick={() => revokeToken(token)}
                              aria-label={`Revoke ${token.name}`}
                            >
                              Revoke
                            </Button>
                          </td>
                        </tr>
                      ))}
                      {gitSyncTokens.length === 0 ? (
                        <tr role="row">
                          <td
                            role="cell"
                            colSpan={5}
                            className="px-4 py-6 text-center text-fg-muted"
                          >
                            No Git sync tokens configured.
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </FramedCard>
              <p className="text-xs text-fg-muted">
                Revoking a Git sync token stops mirroring for every project it covers until CI
                stores a new one.
              </p>
            </>
          ) : null}
        </TabsContent>
      </Tabs>

      {confirmation}
      <ConfirmDialog
        open={resetTarget !== null}
        onOpenChange={(open) => (open ? undefined : setResetTarget(null))}
        title={`Reset ${resetTarget?.name ?? 'this member'}'s second factors?`}
        description="This removes their passkeys, authenticator app and backup codes, signs them out everywhere and revokes their app authorizations. They get an email and set up a new factor when they next sign in."
        confirmLabel="Reset MFA"
        destructive
        onConfirm={() => {
          const target = resetTarget;
          setResetTarget(null);
          if (target) void resetMfa(target);
        }}
      />

      <InviteMemberDialog open={inviteOpen} onOpenChange={setInviteOpen} />
      <CreateTeamDialog open={createTeamOpen} onOpenChange={setCreateTeamOpen} />
      <CreateServiceTokenDialog open={createTokenOpen} onOpenChange={setCreateTokenOpen} />
      <CreateGitSyncTokenDialog
        open={createGitSyncTokenOpen}
        onOpenChange={setCreateGitSyncTokenOpen}
      />
    </div>
  );
}

function TeamRow({
  setAction,
  team,
  orgId,
  allUsers,
  nameOf,
}: {
  setAction: (action: AdminAction) => void;
  team: TeamView;
  orgId: string | undefined;
  allUsers: DirectoryUserView[];
  nameOf: (id: string) => string;
}) {
  const membersQuery = useTeamMembers(orgId, team.id);
  const addMemberMutation = useAddTeamMember(orgId, team.id);
  const removeMemberMutation = useRemoveTeamMember(orgId, team.id);

  const [selectedUser, setSelectedUser] = useState<string>('');

  const members = useMemo(() => membersQuery.data ?? [], [membersQuery.data]);

  const availableUsers = useMemo(
    () => allUsers.filter((u) => !members.some((m) => m.user_id === u.id)),
    [allUsers, members],
  );

  function handleAdd() {
    if (!selectedUser) return;
    addMemberMutation.mutate(selectedUser, { onSuccess: () => setSelectedUser('') });
  }

  return (
    <tr role="row">
      <td role="cell" data-label="Team">
        <p className="font-medium">{team.title}</p>
        {team.agent_sponsor && (
          <p className="text-xs text-fg-muted">
            Created by an agent for {nameOf(team.agent_sponsor)}
          </p>
        )}
        <p className="font-mono text-xs text-fg-muted">{team.slug}</p>
      </td>
      <td role="cell" data-label="Members" className="max-md:col-span-full">
        <span className="mb-1 block text-xs text-fg-muted tabular-nums">
          {members.length} {members.length === 1 ? 'member' : 'members'}
        </span>
        <div className="flex flex-wrap gap-2">
          {members.map((m) => (
            <span
              key={m.user_id}
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-xs text-fg"
            >
              <span>{nameOf(m.user_id)}</span>
              <button
                type="button"
                onClick={() =>
                  setAction({
                    title: `Remove ${nameOf(m.user_id)} from ${team.title}?`,
                    label: 'Remove',
                    description:
                      'This removes their team membership but keeps their organization account.',
                    run: () => removeMemberMutation.mutateAsync(m.user_id),
                  })
                }
                disabled={removeMemberMutation.isPending}
                className="text-fg-muted hover:text-fg"
                aria-label={`Remove ${nameOf(m.user_id)} from ${team.title}`}
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
          {members.length === 0 ? (
            <span className="text-xs text-fg-muted italic">No team members yet.</span>
          ) : null}
        </div>
      </td>
      <td role="cell" data-label="Add member" className="text-right max-md:col-span-full">
        {' '}
        <div className="flex items-center justify-end gap-2">
          <Select value={selectedUser} onValueChange={setSelectedUser}>
            <SelectTrigger
              aria-label={`Choose a member for ${team.title}`}
              className="w-48 min-w-0 text-sm"
            >
              <SelectValue placeholder="Add member..." />
            </SelectTrigger>
            <SelectContent>
              {availableUsers.map((u) => (
                <SelectItem key={u.id} value={u.id}>
                  {u.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            size="icon"
            variant="secondary"
            onClick={handleAdd}
            disabled={!selectedUser || addMemberMutation.isPending}
            aria-label={`Add user to ${team.title}`}
          >
            <UserPlus className="size-3.5" />
          </Button>
        </div>
        {addMemberMutation.isError && (
          <p role="alert" className="text-sm text-danger">
            {friendlyAdminError(addMemberMutation.error)}
          </p>
        )}
      </td>
    </tr>
  );
}
