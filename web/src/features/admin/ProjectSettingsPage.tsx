import { ProjectVariables } from './ProjectVariables';
import { FramedCard } from '../../ui/layout/FramedCard';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { PublishPolicySettings } from '../functions/PublishPolicySettings';
import { FunctionLimit } from '../functions/FunctionLimit';
import { sessionStore } from '../../api/token-store';
import { FunctionPolicy } from '../functions/FunctionPolicy';
import { GitStatusSection } from '../git/GitStatusSection';
import { useMemo, useState } from 'react';
import { useParams } from '@tanstack/react-router';
import { PageHeader } from '../../ui/layout/PageHeader';
import { ProjectProfileForm } from '../profile/ProjectProfileForm';
import { Button } from '../../ui/primitives/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../ui/primitives/select';
import { useMe } from '../../api/hooks';
import { useOrgContext } from '../context/OrgContext';
import { useDirectoryNames } from '../context/names';
import {
  friendlyAdminError,
  useGrantProjectMember,
  useProjectMembers,
  useRevokeProjectMember,
  type ProjectRole,
} from './hooks';
import { Shield, UserPlus, X } from 'lucide-react';
import { SlackSection } from '../settings/SlackSection';

export interface ProjectSettingsPageProps {
  project?: string;
}

export function ProjectSettingsPage({ project: propProject }: ProjectSettingsPageProps = {}) {
  let paramProject: string | undefined;
  try {
    const params = useParams({ strict: false }) as { project?: string };
    paramProject = params?.project;
  } catch {
    // Outside RouterProvider
  }
  const me = useMe();
  const { projects, directory } = useOrgContext();
  const { nameOf } = useDirectoryNames();

  const projectParam = propProject ?? paramProject ?? projects[0]?.slug;
  const currentProject = useMemo(
    () => projects.find((p) => p.id === projectParam || p.slug === projectParam),
    [projects, projectParam],
  );

  const projectId = currentProject?.id;
  const hasProjectAdminScope = Boolean(me.data?.credential.scopes?.includes('project:admin'));
  const membersQuery = useProjectMembers(projectId, { enabled: hasProjectAdminScope });
  const grantMutation = useGrantProjectMember(projectId);
  const revokeMutation = useRevokeProjectMember(projectId);

  const [removal, setRemoval] = useState<{ projectId: string; userId: string }>();
  const [selectedUser, setSelectedUser] = useState<string>('');
  const [selectedRole, setSelectedRole] = useState<ProjectRole>('editor');
  const [error, setError] = useState<string | null>(null);

  const members = useMemo(() => membersQuery.data ?? [], [membersQuery.data]);
  const currentUserId = me.data?.user?.id;
  const isOrgAdmin = me.data?.org.role === 'owner' || me.data?.org.role === 'admin';
  const myProjectRole = members.find((m) => m.user_id === currentUserId)?.role;
  const canManage = isOrgAdmin || myProjectRole === 'admin';

  const availableUsers = useMemo(
    () => directory.users.filter((u) => !members.some((m) => m.user_id === u.id)),
    [directory.users, members],
  );

  async function handleAddMember() {
    if (!selectedUser) return;
    setError(null);
    try {
      await grantMutation.mutateAsync({
        userId: selectedUser,
        role: selectedRole,
      });
      setSelectedUser('');
    } catch (err) {
      setError(friendlyAdminError(err));
    }
  }

  async function handleRoleChange(userId: string, newRole: ProjectRole) {
    setError(null);
    try {
      await grantMutation.mutateAsync({
        userId,
        role: newRole,
      });
    } catch (err) {
      setError(friendlyAdminError(err));
    }
  }

  if (!currentProject) {
    return (
      <div className="w-full">
        <PageHeader title="Project settings" description="Project not found." />
      </div>
    );
  }

  if (me.data && !hasProjectAdminScope) {
    return (
      <div className="w-full">
        <PageHeader
          title={`${currentProject.title} settings`}
          description={`Manage project membership and access controls for ${currentProject.title} (${currentProject.slug}).`}
        />
        {me.data.credential.scopes?.includes('runbooks:read') ? (
          <>
            <ProjectVariables
              key={'variables-' + currentProject.id}
              project={currentProject.id}
              admin={false}
            />
            <GitStatusSection key={'git-' + currentProject.id} project={currentProject.id} />
          </>
        ) : null}
        <div
          role="status"
          className="mt-6 rounded-lg bg-surface p-4 text-sm shadow-card ring-1 ring-edge"
        >
          <h3 className="font-semibold text-fg">
            Sign in with email or Google to manage project settings
          </h3>
          <p className="mt-1 text-fg-muted">
            You are currently signed in with a personal access token. Managing project settings
            requires signing in with email or Google.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full">
      <PageHeader
        title={`${currentProject.title} settings`}
        description={`Manage project membership and access controls for ${currentProject.title} (${currentProject.slug}).`}
      />

      <div className="grid gap-6">
        <FramedCard title="Name and image" bodyClassName="p-4">
          <ProjectProfileForm
            key={currentProject.id + currentProject.title}
            projectId={currentProject.id}
            slug={currentProject.slug}
            title={currentProject.title}
            canEdit={canManage && hasProjectAdminScope}
          />
        </FramedCard>
        <GitStatusSection key={'git-' + currentProject.id} project={currentProject.id} />
        <FunctionPolicy
          key={'functions-' + currentProject.id}
          project={currentProject.id}
          canManage={canManage && hasProjectAdminScope}
        />
        {isOrgAdmin &&
          hasProjectAdminScope &&
          me.data?.user &&
          sessionStore.getKind() === 'cookie' && (
            <FunctionLimit
              key={'limit-' + currentProject.id}
              project={currentProject.id}
              org={me.data.org.id}
            />
          )}
        {me.data?.credential.scopes.includes('runbooks:read') && (
          <ProjectVariables
            key={'variables-' + currentProject.id}
            project={currentProject.id}
            admin={canManage && hasProjectAdminScope}
          />
        )}
        <PublishPolicySettings
          project={currentProject.id}
          canManage={canManage && hasProjectAdminScope}
        />
        <SlackSection projectRef={currentProject.slug} />
        <FramedCard title="Project members">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-4">
            <div>
              <p className="text-xs text-fg-muted">
                Users with direct role assignments in this project.
              </p>
            </div>

            {canManage ? (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Select value={selectedUser} onValueChange={setSelectedUser}>
                  <SelectTrigger className="w-full sm:w-48 text-sm" aria-label="Select user to add">
                    <SelectValue placeholder="Select user..." />
                  </SelectTrigger>
                  <SelectContent>
                    {availableUsers.map((u) => (
                      <SelectItem key={u.id} value={u.id}>
                        {u.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={selectedRole}
                  onValueChange={(val) => setSelectedRole(val as ProjectRole)}
                >
                  <SelectTrigger className="w-28 text-xs" aria-label="Select project role">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="viewer">Viewer</SelectItem>
                    <SelectItem value="operator">Operator</SelectItem>
                    <SelectItem value="editor">Editor</SelectItem>
                    <SelectItem value="admin">Admin</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  onClick={() => void handleAddMember()}
                  disabled={!selectedUser || grantMutation.isPending}
                  aria-label="Add project member"
                >
                  <UserPlus className="size-3.5 mr-1" />
                  <span>Add</span>
                </Button>
              </div>
            ) : null}
          </div>

          {error ? (
            <p role="alert" className="mt-3 px-4 text-xs text-verdict-fail-fg font-medium">
              {error}
            </p>
          ) : null}

          {!canManage ? (
            <div className="mt-4 px-4 text-xs text-fg-muted flex items-center gap-2">
              <Shield className="size-4 shrink-0 text-fg-muted" />
              <span>
                You have read-only access to project membership. Ask a project administrator to
                change members.
              </span>
            </div>
          ) : null}

          <div className="mt-4 min-w-0 overflow-x-auto">
            <table role="table" aria-label="Project members" className="console-table">
              <thead role="rowgroup">
                <tr role="row" className="border-b border-border text-fg-muted">
                  <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                    User
                  </th>
                  <th role="columnheader" scope="col" className="px-4 py-2.5 font-semibold">
                    Role
                  </th>
                  {canManage ? (
                    <th
                      role="columnheader"
                      scope="col"
                      className="px-4 py-2.5 font-semibold text-right"
                    >
                      Actions
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody role="rowgroup">
                {members.map((member) => (
                  <tr role="row" key={member.user_id} className="transition-colors">
                    <td role="cell" data-label="User" className="px-4 py-3">
                      <div className="flex flex-col">
                        <span className="font-medium text-fg">{nameOf(member.user_id)}</span>
                        <span className="font-mono text-2xs text-fg-muted">{member.user_id}</span>
                      </div>
                    </td>
                    <td role="cell" data-label="Role" className="px-4 py-3">
                      {canManage ? (
                        <Select
                          value={member.role}
                          onValueChange={(val) =>
                            void handleRoleChange(member.user_id, val as ProjectRole)
                          }
                          disabled={grantMutation.isPending}
                        >
                          <SelectTrigger
                            className="w-28 text-xs"
                            aria-label={`Change role for ${nameOf(member.user_id)}`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="viewer">Viewer</SelectItem>
                            <SelectItem value="operator">Operator</SelectItem>
                            <SelectItem value="editor">Editor</SelectItem>
                            <SelectItem value="admin">Admin</SelectItem>
                          </SelectContent>
                        </Select>
                      ) : (
                        <span className="inline-flex rounded border border-border px-2 py-0.5 text-xs capitalize text-fg">
                          {member.role}
                        </span>
                      )}
                    </td>
                    {canManage ? (
                      <td role="cell" data-label="Actions" className="px-4 py-3 text-right">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={revokeMutation.isPending}
                          onClick={() => {
                            revokeMutation.reset();
                            setRemoval({ projectId: currentProject.id, userId: member.user_id });
                          }}
                          aria-label={`Remove ${nameOf(member.user_id)} from project`}
                        >
                          <X className="size-3.5 mr-1" />
                          <span>Remove</span>
                        </Button>
                      </td>
                    ) : null}
                  </tr>
                ))}
                {members.length === 0 ? (
                  <tr role="row">
                    <td
                      role="cell"
                      colSpan={canManage ? 3 : 2}
                      className="px-4 py-6 text-center text-fg-muted"
                    >
                      No members assigned to this project yet.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </FramedCard>
      </div>
      {removal?.projectId === currentProject.id && (
        <ConfirmDialog
          open
          title={`Remove ${nameOf(removal.userId)} from ${currentProject.title}?`}
          description="This removes their project membership but keeps their organization account."
          destructive
          confirmLabel="Remove"
          pending={revokeMutation.isPending}
          error={revokeMutation.isError ? friendlyAdminError(revokeMutation.error) : undefined}
          onOpenChange={(open) => {
            if (!open && !revokeMutation.isPending) setRemoval(undefined);
          }}
          onConfirm={() =>
            revokeMutation.mutate(removal.userId, { onSuccess: () => setRemoval(undefined) })
          }
        />
      )}
    </div>
  );
}
