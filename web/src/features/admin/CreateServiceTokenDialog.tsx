import { useState, type FormEvent } from 'react';
import { Button } from '../../ui/primitives/button';
import { Checkbox } from '../../ui/primitives/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/primitives/dialog';
import { Input } from '../../ui/primitives/input';
import { Label } from '../../ui/primitives/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../ui/primitives/select';
import { useRunbooks } from '../../api/hooks';
import { useTriggerSigning, triggerSecurityError } from '../runbook/TriggerSecurity';
import { ServiceTokenTrigger, tokenProject } from './ServiceTokenTrigger';
import { useOrgContext } from '../context/OrgContext';
import {
  friendlyAdminError,
  useCreateServiceToken,
  type ProjectRole,
  type TokenSecretView,
} from './hooks';
import { Check, Copy } from 'lucide-react';

export interface CreateServiceTokenDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
}

const AVAILABLE_SCOPES = [
  { id: 'runbooks:read', label: 'runbooks:read', desc: 'Read runbooks and versions' },
  { id: 'runbooks:write', label: 'runbooks:write', desc: 'Edit draft runbooks' },
  { id: 'runbooks:publish', label: 'runbooks:publish', desc: 'Publish runbook versions' },
  { id: 'executions:read', label: 'executions:read', desc: 'View executions and logs' },
  { id: 'executions:start', label: 'executions:start', desc: 'Start and rerun executions' },
  { id: 'executions:act', label: 'executions:act', desc: 'Complete checklists and reviews' },
  { id: 'executions:admin', label: 'executions:admin', desc: 'Pause, resume, and cancel runs' },
  { id: 'skills:read', label: 'skills:read', desc: 'Read project skills' },
];

const EXPIRY_OPTIONS = [
  { label: '30 days', days: 30 },
  { label: '90 days (default)', days: 90 },
  { label: '1 year', days: 365 },
  { label: 'No expiry', days: 0 },
];

export function CreateServiceTokenDialog({ open, onOpenChange }: CreateServiceTokenDialogProps) {
  const { projects } = useOrgContext();
  const createMutation = useCreateServiceToken();

  const [name, setName] = useState('');
  const [chosenProject, setProject] = useState(projects[0]?.id ?? '');
  // The dialog mounts before the organization's projects load.
  const project = chosenProject || projects[0]?.id || '';
  const [role, setRole] = useState<ProjectRole>('editor');
  const [selectedScopes, setSelectedScopes] = useState<string[]>([
    'runbooks:read',
    'executions:read',
    'executions:start',
  ]);
  const [expiryDays, setExpiryDays] = useState(90);
  // An empty selection after a project change must never widen a token's scopes.
  const [runbook, setRunbook] = useState('unbound');
  const restricted = runbook !== 'unbound';
  const [trigger, setTrigger] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [createdSecret, setCreatedSecret] = useState<TokenSecretView | null>(null);
  const [copied, setCopied] = useState(false);

  const catalog = useRunbooks(open ? project : undefined);
  const published = catalog.data?.filter((book) => !book.archived && book.latest_version != null);
  const triggers = useTriggerSigning(
    project,
    runbook,
    open && restricted && !!runbook && !createdSecret,
  );
  const validBinding =
    !restricted ||
    (!catalog.isError &&
      published?.some((book) => book.runbook_id === runbook) &&
      !triggers.isError &&
      !triggers.isFetching &&
      triggers.data?.has(trigger));

  function chooseRunbook(id: string) {
    setRunbook(id);
    setTrigger('');
    setError(null);
  }

  function reset() {
    setName('');
    setProject(projects[0]?.id ?? '');
    setRole('editor');
    setSelectedScopes(['runbooks:read', 'executions:read', 'executions:start']);
    setExpiryDays(90);
    chooseRunbook('unbound');
    setCreatedSecret(null);
    setCopied(false);
  }

  function handleClose(nextOpen: boolean) {
    if (!nextOpen) reset();
    onOpenChange(nextOpen);
  }

  function toggleScope(scopeId: string) {
    if (selectedScopes.includes(scopeId)) {
      setSelectedScopes(selectedScopes.filter((s) => s !== scopeId));
    } else {
      setSelectedScopes([...selectedScopes, scopeId]);
    }
  }

  async function handleCopy() {
    if (!createdSecret?.secret) return;
    await navigator.clipboard.writeText(createdSecret.secret);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      setError('Token name is required.');
      return;
    }
    if (!project) {
      setError('Please select a project for this service token.');
      return;
    }
    if (!validBinding) return;
    setError(null);

    const expires_at_ms = expiryDays > 0 ? Date.now() + expiryDays * 24 * 60 * 60 * 1000 : null;

    try {
      const result = await createMutation.mutateAsync({
        name: name.trim(),
        project,
        role,
        // A trigger-bound token may do nothing else.
        scopes: restricted ? ['executions:start'] : selectedScopes,
        expires_at_ms,
        ...(restricted ? { trigger: { runbook, trigger } } : {}),
      });
      setCreatedSecret(result);
    } catch (err) {
      setError(friendlyAdminError(err));
    }
  }

  if (createdSecret) {
    return (
      <Dialog open={open} onOpenChange={handleClose}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Service token created</DialogTitle>
            <DialogDescription>
              Copy this token now. You will not be able to view it again once this dialog closes.
            </DialogDescription>
          </DialogHeader>

          <div className="grid min-w-0 gap-4 py-2">
            {createdSecret.token.trigger && (
              <div className="grid min-w-0 gap-1.5 text-sm">
                Webhook trigger
                <ServiceTokenTrigger
                  binding={createdSecret.token.trigger}
                  projectId={tokenProject(createdSecret.token) ?? project}
                  catalog={catalog}
                  keepDialogOpen
                />
              </div>
            )}
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="service-token-secret">Token secret</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="service-token-secret"
                  readOnly
                  value={createdSecret.secret}
                  className="font-mono text-xs select-all bg-surface"
                />
                <Button
                  type="button"
                  variant="secondary"

                  onClick={() => void handleCopy()}
                  aria-label="Copy token secret"
                >
                  {copied ? (
                    <Check className="size-4 text-verdict-pass-fg" />
                  ) : (
                    <Copy className="size-4" />
                  )}
                </Button>
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button type="button" onClick={() => handleClose(false)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Create service token</DialogTitle>
          <DialogDescription>
            Service tokens authenticate automated pipelines, CI/CD, and monitoring daemons within a
            project.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="grid min-w-0 gap-4 py-2">
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="service-token-name">Token name</Label>
            <Input
              id="service-token-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. GitHub Actions CI"
              required
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="service-token-project">Project</Label>
              <Select
                value={project}
                onValueChange={(value) => {
                  setProject(value);
                  if (restricted) chooseRunbook('');
                }}
              >
                <SelectTrigger id="service-token-project">
                  <SelectValue placeholder="Select project" />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="service-token-role">Project role</Label>
              <Select value={role} onValueChange={(v) => setRole(v as ProjectRole)}>
                <SelectTrigger id="service-token-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="viewer">Viewer</SelectItem>
                  <SelectItem value="operator">Operator</SelectItem>
                  <SelectItem value="editor">Editor</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="service-token-expiry">Expiration</Label>
            <Select value={String(expiryDays)} onValueChange={(val) => setExpiryDays(Number(val))}>
              <SelectTrigger id="service-token-expiry">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRY_OPTIONS.map((opt) => (
                  <SelectItem key={opt.days} value={String(opt.days)}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="service-token-runbook">Limit to a runbook trigger (optional)</Label>
            <Select value={runbook} onValueChange={chooseRunbook}>
              <SelectTrigger
                id="service-token-runbook"
                aria-describedby="service-token-trigger-hint"
              >
                <SelectValue placeholder="Choose a runbook" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="unbound">No trigger restriction</SelectItem>
                {published?.map((book) => (
                  <SelectItem key={book.runbook_id} value={book.runbook_id}>
                    {book.slug}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id="service-token-trigger-hint" className="text-xs text-fg-muted">
              A restricted token can only start one webhook trigger on a published runbook.
            </p>
            {catalog.isError ? (
              <p role="alert" className="text-xs text-danger-text">
                Could not load runbooks for this project.
              </p>
            ) : catalog.isPending ? (
              <p role="status" className="text-xs text-fg-muted">
                Loading runbooks…
              </p>
            ) : !published?.length ? (
              <p role="status" className="text-xs text-fg-muted">
                Publish a runbook with a webhook trigger to restrict a token.
              </p>
            ) : null}
            {restricted &&
              runbook &&
              (triggers.isError ? (
                <p role="alert" className="text-xs text-danger-text">
                  Could not load webhook triggers. {triggerSecurityError(triggers.error)}
                </p>
              ) : triggers.isPending ? (
                <p role="status" className="text-xs text-fg-muted">
                  Loading webhook triggers…
                </p>
              ) : !triggers.data.size ? (
                <p role="status" className="text-xs text-fg-muted">
                  This runbook has no webhook triggers. Publish a version with a webhook trigger or
                  choose another runbook.
                </p>
              ) : (
                <>
                  <Label htmlFor="service-token-trigger">Webhook trigger</Label>
                  <Select value={trigger} onValueChange={setTrigger}>
                    <SelectTrigger id="service-token-trigger">
                      <SelectValue placeholder="Choose a trigger" />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from(triggers.data.keys(), (id) => (
                        <SelectItem key={id} value={id}>
                          {id}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </>
              ))}
          </div>

          <div className="grid gap-2 border-t border-border pt-3">
            <span className="text-xs font-medium text-fg">Scopes</span>
            <div className="grid max-h-40 gap-2 overflow-y-auto rounded-md border border-border p-2.5">
              {AVAILABLE_SCOPES.map((scope) => {
                const scopeId = `svc-scope-${scope.id.replace(':', '-')}`;
                return (
                  <div key={scope.id} className="flex items-start gap-2 text-xs text-fg">
                    <Checkbox
                      id={scopeId}
                      checked={
                        restricted
                          ? scope.id === 'executions:start'
                          : selectedScopes.includes(scope.id)
                      }
                      onCheckedChange={() => toggleScope(scope.id)}
                      disabled={createMutation.isPending || restricted}
                    />
                    <label htmlFor={scopeId} className="grid gap-0.5 cursor-pointer">
                      <span className="font-mono font-medium">{scope.label}</span>
                      <span className="text-2xs text-fg-muted">{scope.desc}</span>
                    </label>
                  </div>
                );
              })}
            </div>
          </div>

          {error ? (
            <p role="alert" className="text-xs text-verdict-fail-fg font-medium">
              {error}
            </p>
          ) : null}

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => handleClose(false)}
              disabled={createMutation.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={createMutation.isPending || !validBinding}>
              {createMutation.isPending ? 'Creating...' : 'Create token'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
