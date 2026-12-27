// Directory names for user and team ids (walkthrough #1), from the M1
// directory cache: the org's users and teams, read once and shared through
// the React Query cache with OrgContext. Works without an OrgProvider, so
// any page (or test) can use it. An id the directory does not know shows
// as a short id, never a crash and never the raw 30 characters.
import { useMemo } from 'react';
import { useDirectoryTeams, useDirectoryUsers, useMe } from '../../api/hooks';
import { shortId, type NameOf } from '../../ui/execution/names';

export interface DirectoryNames {
  nameOf: NameOf;
  /** A team reference (its id or slug) as its slug. */
  teamName(reference: string): string;
}

export function useDirectoryNames(fullId = false): DirectoryNames {
  const me = useMe();
  const orgId = me.data?.org.id;
  const users = useDirectoryUsers(orgId);
  const teams = useDirectoryTeams(orgId);
  const self = me.data?.user;
  return useMemo(() => {
    const byId = new Map((users.data ?? []).map((user) => [user.id, user.name]));
    // The signed-in person is always known, even before the directory loads.
    if (self && !byId.has(self.id)) byId.set(self.id, self.name);
    const teamsById = new Map((teams.data ?? []).map((team) => [team.id, team.slug]));
    return {
      nameOf: (userId) => byId.get(userId) ?? (fullId ? userId : shortId(userId)),
      teamName: (reference) => teamsById.get(reference) ?? reference,
    };
  }, [users.data, teams.data, self, fullId]);
}

/** Who published or archived a runbook, from its recorded `kind:id` principal. */
export function authorLabel(principal: string, nameOf: NameOf): string {
  const at = principal.indexOf(':');
  const kind = principal.slice(0, Math.max(at, 0));
  const id = principal.slice(at + 1);
  if (kind === 'human' || kind === 'user') return nameOf(id);
  if (kind === 'agent') return id.startsWith('usr_') ? `An agent for ${nameOf(id)}` : 'An agent';
  if (kind === 'service') return 'A service token';
  if (kind === 'git-sync') return 'Git sync';
  return principal;
}
