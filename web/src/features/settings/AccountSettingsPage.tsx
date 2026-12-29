import { useMe } from '../../api/hooks';
import { AccountHistory } from '../assistant/AccountHistory';
import { FramedCard } from '../../ui/layout/FramedCard';
import { PageHeader } from '../../ui/layout';
import { Link } from '@tanstack/react-router';
import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { AboutSection } from './AboutSection';
import { EmailPreferencesSection } from './EmailPreferencesSection';
import { ProfileSection } from '../profile/ProfileSection';
import { Button } from '../../ui/primitives/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/primitives/tabs';
import { isCookieSession, isPatSession } from '../auth/session';
import { CreatePersonalTokenDialog, type TokenTemplate } from './CreatePersonalTokenDialog';
import { TokenReplacementBadge } from './TokenReplacementBadge';
import { useMySecurity } from '../mfa/hooks';
import { SessionsLocked, sessionsLocked } from '../mfa/SessionsLocked';
import { mfaErrorMessage } from '../mfa/authApi';
import {
  friendlySettingsError,
  useConnectedApps,
  usePersonalTokens,
  useRevokeConnectedApp,
  useRevokeOtherSessions,
  useRevokeSession,
  useRevokeToken,
  useSessions,
} from './hooks';

export function AccountSettingsPage() {
  const [tab, setTab] = useState<'sessions' | 'tokens' | 'apps'>('sessions');
  const [createTokenOpen, setCreateTokenOpen] = useState(false);
  const [template, setTemplate] = useState<TokenTemplate | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const me = useMe().data;
  const isPat = isPatSession();
  const isCookie = isCookieSession();

  const sessionsQuery = useSessions();
  const tokensQuery = usePersonalTokens();
  // Personal tokens follow the policy for the person's current role.
  const mfaRequired = useMySecurity().data?.mfa_required === true;
  const appsQuery = useConnectedApps();

  const revokeSessionMutation = useRevokeSession();
  const revokeOtherSessionsMutation = useRevokeOtherSessions();
  const revokeTokenMutation = useRevokeToken();
  const revokeAppMutation = useRevokeConnectedApp();

  const handleRevokeSession = async (sessionId: string) => {
    setActionError(null);
    try {
      await revokeSessionMutation.mutateAsync(sessionId);
    } catch (err) {
      setActionError(mfaErrorMessage(err));
    }
  };

  const handleRevokeOtherSessions = async () => {
    setActionError(null);
    try {
      await revokeOtherSessionsMutation.mutateAsync();
    } catch (err) {
      setActionError(mfaErrorMessage(err));
    }
  };

  const handleRevokeToken = async (id: string) => {
    setActionError(null);
    try {
      await revokeTokenMutation.mutateAsync(id);
    } catch (err) {
      setActionError(friendlySettingsError(err));
    }
  };

  const handleRevokeApp = async (clientId: string) => {
    setActionError(null);
    try {
      await revokeAppMutation.mutateAsync(clientId);
    } catch (err) {
      setActionError(friendlySettingsError(err));
    }
  };

  return (
    <main className="w-full">
      <PageHeader
        title="Profile"
        description="Your profile, email notifications, sessions, personal tokens and connected apps."
      />
      {actionError ? (
        <div
          role="alert"
          className="mb-4 rounded-md border border-border bg-surface px-4 py-3 text-sm text-fg"
        >
          {actionError}
        </div>
      ) : null}

      <div className="mb-5">
        <ProfileSection />
      </div>

      <div className="mb-5">
        <EmailPreferencesSection />
      </div>

      <FramedCard
        className="mb-5"
        title="Security"
        icon={<ShieldCheck />}
        bodyClassName="flex flex-wrap items-center justify-between gap-3 p-4"
      >
        {' '}
        <p className="text-sm text-fg-muted">
          Passkeys, authenticator app and backup codes for signing in.
        </p>
        <Link
          to="/settings/security"
          className="text-sm font-medium text-accent underline-offset-4 underline"
        >
          Manage security
        </Link>
      </FramedCard>

      {isCookie && me?.org.id && me.credential.scopes?.includes('executions:read') && (
        <AccountHistory
          org={me.org.id}
          canDelete={me.credential.scopes.includes('executions:act')}
        />
      )}
      <Tabs value={tab} onValueChange={(val) => setTab(val as typeof tab)}>
        <TabsList className="mb-6">
          <TabsTrigger value="sessions">Sessions</TabsTrigger>
          <TabsTrigger value="tokens">Personal tokens</TabsTrigger>
          <TabsTrigger value="apps">Connected apps</TabsTrigger>
        </TabsList>

        {/* Sessions Tab */}
        <TabsContent value="sessions" className="grid gap-4">
          <FramedCard title="Active sessions" bodyClassName="grid gap-3 p-4 wrap-anywhere">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs text-fg-muted">
                  Devices and browsers that currently hold a live session for your account.
                </p>
              </div>
              {sessionsQuery.data && sessionsQuery.data.length > 1 ? (
                <Button
                  type="button"
                  variant="secondary"

                  disabled={revokeOtherSessionsMutation.isPending}
                  onClick={() => void handleRevokeOtherSessions()}
                >
                  {revokeOtherSessionsMutation.isPending
                    ? 'Revoking…'
                    : 'Revoke all other sessions'}
                </Button>
              ) : null}
            </div>

            {sessionsQuery.isLoading ? (
              <p className="text-sm text-fg-muted">Loading sessions…</p>
            ) : sessionsLocked(sessionsQuery.error) ? (
              <SessionsLocked onVerified={() => void sessionsQuery.refetch()} />
            ) : sessionsQuery.isError ? (
              <p role="alert" className="text-sm text-fg">
                Failed to load active sessions.
              </p>
            ) : !sessionsQuery.data || sessionsQuery.data.length === 0 ? (
              <div className="py-4 text-center text-sm text-fg-muted">
                No active sessions recorded.
              </div>
            ) : (
              <div className="grid divide-y divide-border">
                {sessionsQuery.data.map((sess) => (
                  <div
                    key={sess.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                  >
                    <div className="grid gap-1">
                      <span className="font-medium text-sm text-fg">
                        {sess.userAgent || 'Web browser'}
                      </span>
                      <div className="flex flex-wrap gap-2 text-xs text-fg-muted">
                        {sess.ipAddress ? <span>IP: {sess.ipAddress}</span> : null}
                        <span>Created: {new Date(sess.createdAt).toLocaleDateString()}</span>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"

                      disabled={revokeSessionMutation.isPending}
                      onClick={() => void handleRevokeSession(sess.id)}
                    >
                      Revoke
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </FramedCard>
        </TabsContent>

        {/* Personal Tokens Tab */}
        <TabsContent value="tokens" className="grid gap-4">
          <FramedCard title="Personal tokens" bodyClassName="grid gap-3 p-4 wrap-anywhere">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs text-fg-muted">
                  Tokens granting API or CLI access on your behalf.
                </p>
              </div>
              {isCookie ? (
                <Button type="button" onClick={() => setCreateTokenOpen(true)}>
                  Generate new token
                </Button>
              ) : null}
            </div>

            {isPat ? (
              <div role="status" className="py-4 text-sm">
                <h3 className="font-semibold text-fg">
                  Sign in with email or Google to manage tokens (F90)
                </h3>
                <p className="mt-1 text-fg-muted">
                  You are currently signed in with a personal access token. Creating and managing
                  personal tokens requires signing in with email or Google.
                </p>
              </div>
            ) : tokensQuery.isLoading ? (
              <p className="text-sm text-fg-muted">Loading tokens…</p>
            ) : tokensQuery.isError ? (
              <p role="alert" className="text-sm text-fg">
                Failed to load personal tokens.
              </p>
            ) : !tokensQuery.data || tokensQuery.data.length === 0 ? (
              <div className="py-4 text-center text-sm text-fg-muted">
                No personal tokens yet. Generate one for CLI access or scripts.
              </div>
            ) : (
              <div className="grid divide-y divide-border">
                {tokensQuery.data.map((tok) => (
                  <div
                    key={tok.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                  >
                    <div className="grid gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-sm text-fg">{tok.name}</span>
                        <span className="font-mono text-xs text-fg-muted">{tok.id}</span>
                      </div>
                      {mfaRequired && tok.fresh_mfa_at_issue !== true ? (
                        <TokenReplacementBadge
                          guidance="Create a replacement with the same scopes (you will confirm it is you), switch your scripts to it, then revoke this one. For the CLI, run runbook login again."
                          onReplace={
                            isCookie
                              ? () => {
                                  setTemplate({
                                    name: `${tok.name} (replacement)`,
                                    scopes: tok.scopes,
                                    projects: tok.projects ?? [],
                                  });
                                  setCreateTokenOpen(true);
                                }
                              : undefined
                          }
                        />
                      ) : null}
                      <div className="flex flex-wrap gap-1 pt-1">
                        {tok.scopes.map((scope) => (
                          <span
                            key={scope}
                            className="rounded border border-border bg-bg px-1.5 py-0.5 font-mono text-2xs text-fg"
                          >
                            {scope}
                          </span>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-3 pt-1 text-xs text-fg-muted">
                        {tok.created_at_ms ? (
                          <span>Created {new Date(tok.created_at_ms).toLocaleDateString()}</span>
                        ) : null}
                        {tok.expires_at_ms ? (
                          <span>Expires {new Date(tok.expires_at_ms).toLocaleDateString()}</span>
                        ) : null}
                        {tok.last_used_at_ms ? (
                          <span>
                            Last used {new Date(tok.last_used_at_ms).toLocaleDateString()}
                          </span>
                        ) : (
                          <span>Never used</span>
                        )}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"

                      disabled={revokeTokenMutation.isPending}
                      onClick={() => void handleRevokeToken(tok.id)}
                    >
                      Revoke
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <CreatePersonalTokenDialog
              key={template ? `replace-${template.name}` : 'new'}
              open={createTokenOpen}
              template={template}
              onOpenChange={(open) => {
                setCreateTokenOpen(open);
                if (!open) setTemplate(null);
              }}
            />
          </FramedCard>
        </TabsContent>

        {/* Connected Apps Tab */}
        <TabsContent value="apps" className="grid gap-4">
          <FramedCard title="Connected applications" bodyClassName="grid gap-3 p-4 wrap-anywhere">
            <div>
              <p className="text-xs text-fg-muted">
                Remote MCP clients authorized via OAuth 2.1 to access The Runbook tools.
              </p>
            </div>

            {appsQuery.isLoading ? (
              <p className="text-sm text-fg-muted">Loading connected applications…</p>
            ) : appsQuery.isError ? (
              <p role="alert" className="text-sm text-fg">
                Failed to load connected applications.
              </p>
            ) : !appsQuery.data || appsQuery.data.length === 0 ? (
              <div className="py-4 text-center text-sm text-fg-muted">
                No connected apps. Remote MCP clients that you authorize will appear here.
              </div>
            ) : (
              <div className="grid divide-y divide-border">
                {appsQuery.data.map((app) => (
                  <div
                    key={app.client_id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                  >
                    <div className="grid gap-1">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-sm text-fg">
                          {app.client_name || app.client_id}
                        </span>
                        {app.client_name ? (
                          <span className="font-mono text-xs text-fg-muted">{app.client_id}</span>
                        ) : null}
                      </div>
                      {app.redirect_hosts.length > 0 ? (
                        <p className="text-xs text-fg-muted">
                          Redirects: {app.redirect_hosts.join(', ')}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap gap-1 pt-1">
                        {app.scopes.map((scope) => (
                          <span
                            key={scope}
                            className="rounded border border-border bg-bg px-1.5 py-0.5 font-mono text-2xs text-fg"
                          >
                            {scope}
                          </span>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-3 pt-1 text-xs text-fg-muted">
                        <span>Authorized {new Date(app.created_at_ms).toLocaleDateString()}</span>
                        <span>Expires {new Date(app.expires_at_ms).toLocaleDateString()}</span>
                        {app.last_used_at_ms ? (
                          <span>
                            Last token {new Date(app.last_used_at_ms).toLocaleDateString()}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"

                      disabled={revokeAppMutation.isPending}
                      onClick={() => void handleRevokeApp(app.client_id)}
                    >
                      Revoke access
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </FramedCard>
        </TabsContent>
      </Tabs>

      <div className="mt-5">
        <AboutSection />
      </div>
    </main>
  );
}
