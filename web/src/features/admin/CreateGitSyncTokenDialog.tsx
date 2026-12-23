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
import { useOrgContext } from '../context/OrgContext';
import {
  friendlyAdminError,
  useCreateGitSyncToken,
  type TokenSecretView,
} from './hooks';
import { Check, Copy } from 'lucide-react';

export interface CreateGitSyncTokenDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
}

const EXPIRY_OPTIONS = [
  { label: '90 days', days: 90 },
  { label: '180 days (default)', days: 180 },
  { label: '1 year', days: 365 },
  { label: 'Never expires', days: 'never' },
];

export function CreateGitSyncTokenDialog({ open, onOpenChange }: CreateGitSyncTokenDialogProps) {
  const { projects } = useOrgContext();
  const createMutation = useCreateGitSyncToken();

  const [name, setName] = useState('');
  const [allProjects, setAllProjects] = useState(false);
  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [expiryDays, setExpiryDays] = useState('180');
  const [error, setError] = useState<string | null>(null);
  const [createdSecret, setCreatedSecret] = useState<TokenSecretView | null>(null);
  const [copied, setCopied] = useState(false);

  function reset() {
    setName('');
    setAllProjects(false);
    setSelectedProjects([]);
    setExpiryDays('180');
    setError(null);
    setCreatedSecret(null);
    setCopied(false);
  }

  function handleClose(nextOpen: boolean) {
    if (!nextOpen) {
      reset();
      // Drop the cached mutation result, which holds the one-time secret.
      createMutation.reset();
    }
    onOpenChange(nextOpen);
  }

  function toggleProject(id: string) {
    setSelectedProjects((current) =>
      current.includes(id) ? current.filter((p) => p !== id) : [...current, id],
    );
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
    if (!allProjects && selectedProjects.length === 0) {
      setError('Select at least one project, or choose all projects.');
      return;
    }
    setError(null);
    try {
      const result = await createMutation.mutateAsync({
        name: name.trim(),
        projects: selectedProjects,
        allProjects,
        expiry:
          expiryDays === 'never'
            ? { never_expires: true }
            : { expires_at_ms: Date.now() + Number(expiryDays) * 86_400_000 },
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
            <DialogTitle>Git sync token created</DialogTitle>
            <DialogDescription>
              Copy this token now and store it as the CI secret for the mirror job. You will not be
              able to view it again once this dialog closes.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-2">
            <div className="grid gap-1.5">
              <Label htmlFor="git-sync-token-secret">Token secret</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="git-sync-token-secret"
                  readOnly
                  value={createdSecret.secret}
                  className="font-mono text-xs select-all bg-surface-raised"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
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
          <DialogTitle>Create Git sync token</DialogTitle>
          <DialogDescription>
            Read-only credentials for mirroring published runbooks to Git with{' '}
            <span className="font-mono text-xs">runbook sync pull</span>. A Git sync token can read
            runbooks, functions and skills in its projects and run dry-run checks. It cannot
            publish, start runs, or change anything.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="grid gap-4 py-2">
          <div className="grid gap-1.5">
            <Label htmlFor="git-sync-token-name">Token name</Label>
            <Input
              id="git-sync-token-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Git mirror CI"
              required
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="git-sync-all-projects">Projects</Label>
            <div className="flex items-start gap-2 text-sm text-fg">
              <Checkbox
                id="git-sync-all-projects"
                aria-label="All projects, including ones created later"
                checked={allProjects}
                onCheckedChange={(checked) => setAllProjects(checked === true)}
              />
              <span>
                All projects, including ones created later
                <span className="block text-xs text-fg-muted">
                  One token mirrors every project. Whoever holds it can read runbook, function and
                  skill source across the organization.
                </span>
              </span>
            </div>
            {!allProjects ? (
              <div className="grid gap-1.5 pl-6">
                {projects.map((project) => (
                  <div key={project.id} className="flex items-center gap-2 text-sm text-fg">
                    <Checkbox
                      id={`git-sync-project-${project.id}`}
                      checked={selectedProjects.includes(project.id)}
                      onCheckedChange={() => toggleProject(project.id)}
                    />
                    <Label htmlFor={`git-sync-project-${project.id}`}>{project.title}</Label>
                    <span className="font-mono text-2xs text-fg-muted">{project.slug}</span>
                  </div>
                ))}
                {projects.length === 0 ? (
                  <p className="text-xs text-fg-muted">No projects in this organization yet.</p>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="git-sync-token-expiry">Expires</Label>
            <Select value={expiryDays} onValueChange={setExpiryDays}>
              <SelectTrigger id="git-sync-token-expiry">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRY_OPTIONS.map((option) => (
                  <SelectItem key={option.days} value={String(option.days)}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-fg-muted">
              {expiryDays === 'never'
                ? 'This token works until someone revokes it.'
                : 'To renew, create a new token, update CI, then revoke this one.'}
            </p>
          </div>

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => handleClose(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={createMutation.isPending}>
              Create token
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
