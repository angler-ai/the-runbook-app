import { PictureAvatar } from '../../ui/status/PictureAvatar';
import { Link } from '@tanstack/react-router';
import {
  Check,
  ChevronsUpDown,
  LogOut,
  Monitor,
  Moon,
  Settings,
  Sun,
  UserRound,
} from 'lucide-react';
import type { ProjectView } from '../../api/hooks';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/primitives/popover';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '../../ui/primitives/dropdown-menu';
import { cn } from '../../ui/primitives/cn';
import { useThemePreference, type ThemePreference } from '../../theme';

function initials(text: string): string {
  return (
    text
      .split(/[\s_-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('') || '?'
  );
}

function Avatar({ text, className }: { text: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'before:content-[attr(data-initials)] flex size-7 shrink-0 items-center justify-center rounded-md border border-accent-line bg-accent-subtle text-xs font-medium text-accent',
        className,
      )}
      data-initials={initials(text)}
    />
  );
}

export function ProjectSwitcher({
  orgTitle,
  current,
  projects,
  onSelect,
  onNewProject,
  compact = false,
}: {
  orgTitle: string;
  current: ProjectView | undefined;
  projects: ProjectView[];
  onSelect(slug: string): void;
  onNewProject?(): void;
  compact?: boolean;
}) {
  const label = current?.title ?? 'No project';
  const box = compact ? (
    <ChevronsUpDown className="size-4 text-fg-muted" aria-hidden="true" />
  ) : (
    <span className="min-w-0 flex-1 truncate text-left text-base font-semibold">{label}</span>
  );
  const boxClasses = cn(
    'flex min-w-0 items-center rounded-md',
    compact ? 'size-9 shrink-0 justify-center' : 'h-11 flex-1 gap-2 px-1.5 sm:h-9',
  );
  if (projects.length <= 1 && !onNewProject) {
    return (
      <div className={boxClasses} data-slot="project-switcher">
        {box}
      </div>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Project: ${label} ${orgTitle || 'Organization'}. Switch project`}
        data-slot="project-switcher"
        title={compact ? 'Switch project: ' + label : label}
        className={cn(boxClasses, 'transition-colors duration-[120ms] hover:bg-sidebar-hover')}
      >
        {box}
        {!compact && (
          <ChevronsUpDown className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-(--radix-dropdown-menu-trigger-width) min-w-56"
      >
        <DropdownMenuLabel className="truncate text-xs text-fg-muted">
          {orgTitle || 'Organization'} projects
        </DropdownMenuLabel>
        {projects.map((project) => (
          <DropdownMenuItem key={project.id} onSelect={() => onSelect(project.slug)}>
            <PictureAvatar
              of={{ project: project.id }}
              label={project.title}
              className="size-5 text-2xs"
            />
            <span className="min-w-0 flex-1 truncate">{project.title}</span>
            <span className="font-mono text-2xs text-fg-muted">{project.slug}</span>
            {project.id === current?.id ? (
              <Check className="text-accent" aria-label="Current project" />
            ) : null}
          </DropdownMenuItem>
        ))}
        {onNewProject ? (
          <>
            <div className="my-1 border-t border-border" />
            <DropdownMenuItem onSelect={onNewProject}>
              <span>New project...</span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const THEMES: { value: ThemePreference; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'System', icon: Monitor },
];

/** Light / dark / system as three pressed-or-not buttons (Shelf's theme options). */
export function ThemeToggle({ className }: { className?: string }) {
  const [preference, setPreference] = useThemePreference();
  return (
    <div role="group" aria-label="Appearance" className={cn('flex gap-1.5', className)}>
      {THEMES.map(({ value, label, icon: Icon }) => (
        <button
          key={value}
          type="button"
          aria-pressed={preference === value}
          onClick={() => setPreference(value)}
          className={cn(
            'flex flex-1 flex-col items-center gap-1.5 rounded-md border px-2 py-2.5 text-2xs transition-colors duration-[120ms]',
            preference === value
              ? 'border-accent bg-accent-subtle text-accent-strong'
              : 'border-border-input text-fg-muted hover:bg-hover hover:text-fg',
          )}
        >
          <Icon className="size-4" aria-hidden="true" />
          {label}
        </button>
      ))}
    </div>
  );
}

export function UserMenu({
  name,
  userId,
  role,
  signingOut,
  onSignOut,
  compact = false,
}: {
  name: string;
  /** Whose photo the avatar shows. */
  userId?: string;
  role: string | undefined;
  signingOut: boolean;
  onSignOut(): void;
  /** The avatar alone, for the collapsed sidebar's rail. */
  compact?: boolean;
}) {
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`Account: ${name}${role && !compact ? ` ${role}` : ''}`}
        title={compact ? name : undefined}
        className={
          compact
            ? 'flex size-9 items-center justify-center rounded-md transition-colors duration-[120ms] hover:bg-sidebar-hover'
            : 'flex h-11 w-full items-center gap-2.5 rounded-md px-1.5 text-left transition-colors duration-[120ms] hover:bg-sidebar-hover'
        }
      >
        {userId ? (
          <PictureAvatar decorativeInitials of={{ user: userId }} label={name} className="size-6" />
        ) : (
          <Avatar text={name} className="rounded-full" />
        )}
        {!compact && <span className="min-w-0 flex-1 truncate text-base text-fg">{name}</span>}
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-64" aria-label="Account">
        {role && (
          <p className="mb-3 truncate text-sm text-fg">
            {name} · {role}
          </p>
        )}
        <p className="text-xs font-medium text-fg-muted">Appearance</p>
        <ThemeToggle className="mt-2.5 mb-3" />
        <div className="-mx-4 border-t border-border" />
        <Link
          to="/settings"
          className="mt-2.5 flex min-h-11 w-full items-center gap-2.5 rounded-md px-2 py-2 text-sm sm:min-h-0 text-fg hover:bg-hover"
        >
          <UserRound className="size-4 text-fg-muted" aria-hidden="true" />
          Profile
        </Link>
        <Link
          to="/settings/organization"
          className="mt-1 flex min-h-11 w-full items-center gap-2.5 rounded-md px-2 py-2 text-sm sm:min-h-0 text-fg hover:bg-hover"
        >
          <Settings className="size-4 text-fg-muted" aria-hidden="true" />
          Organization settings
        </Link>
        <button
          type="button"
          disabled={signingOut}
          onClick={onSignOut}
          className="mt-1 flex min-h-11 w-full items-center gap-2.5 rounded-md px-2 py-2 text-sm sm:min-h-0 text-fg hover:bg-hover disabled:opacity-50"
        >
          <LogOut className="size-4 text-fg-muted" aria-hidden="true" />
          Sign out
        </button>
      </PopoverContent>
    </Popover>
  );
}
