import { useQuery } from '@tanstack/react-query';
import { useMe } from '../../api/hooks';
import { authorLabel, useDirectoryNames } from '../context/names';
import { draftQueryOptions, useSaveDraft, useRunbook, publishedSource } from '../editor/hooks';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { nativeSelectClasses } from '../../ui/primitives/input';
// Versions page (M3): cursor-paged version list; compare any two
// versions (selects) or adjacent versions (the list's Compare action)
// through the VersionDiffView route, with both sources for DiffView.
import { useState } from 'react';
import { ApiError } from '../../api/client';
import { ErrorState, PageHeader, Skeleton } from '../../ui/layout';
import { DiffView, VersionList } from '../../ui/lists';
import { Button } from '../../ui/primitives/button';
import { Label } from '../../ui/primitives/label';
import { useVersionDiff, useVersionSource, useVersions, versionRef } from './hooks';

/**
 * `embedded`: shown inside another page (the runbook page's Versions tab),
 * whose header is the page's one h1, so this adds none of its own.
 */
export function VersionsPage({
  runbookId,
  embedded = false,
}: {
  runbookId: string;
  embedded?: boolean;
}) {
  const [restore, setRestore] = useState<number>();
  const [result, setResult] = useState('');
  const me = useMe();
  const names = useDirectoryNames();
  const book = useRunbook(runbookId);
  const canRestore =
    book.data?.origin === 'ui' &&
    !book.data.archived &&
    me.data?.credential.scopes.includes('runbooks:write');
  const save = useSaveDraft(runbookId);
  const comparison = useQuery({
    queryKey: ['restore-version', runbookId, restore],
    enabled: !!restore && !!canRestore,
    // Keep the ETag tied to the diff the author reviewed, even after tab focus.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    queryFn: async () => {
      const [before, after] = await Promise.all([
        draftQueryOptions(runbookId).queryFn(),
        publishedSource(runbookId, restore!),
      ]);
      return { before, after };
    },
  });
  const versionsQuery = useVersions(runbookId);
  const versions = (versionsQuery.data?.pages ?? []).flatMap((page) => page.items);
  const [from, setFrom] = useState<string>('');
  const [to, setTo] = useState<string>('');
  const [comparing, setComparing] = useState<{ a: string; b: string } | null>(null);

  const diff = useVersionDiff(runbookId, comparing?.a ?? null, comparing?.b ?? null);
  const sourceA = useVersionSource(runbookId, comparing?.a ?? null);
  const sourceB = useVersionSource(runbookId, comparing?.b ?? null);

  const options = versions.map((version) => ({
    ref: versionRef(version),
    label:
      version.runbook_version != null
        ? `v${version.runbook_version}`
        : `preview ${version.runbook_version_id}`,
  }));
  const fromValue = from || options[1]?.ref || options[0]?.ref || '';
  const toValue = to || options[0]?.ref || '';

  return (
    <>
      {embedded ? null : <PageHeader title="Versions" />}
      {result && <p role="status">{result}</p>}
      {restore && canRestore && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open && !save.isPending) setRestore(undefined);
          }}
          title={`Restore v${restore} as draft?`}
          description="Replace the current saved draft. Existing versions and runs stay unchanged. Review the new draft in the editor before publishing."
          destructive
          confirmLabel="Replace draft"
          pending={save.isPending}
          confirmDisabled={
            !comparison.data?.before.etag ||
            comparison.isFetching ||
            comparison.isError ||
            comparison.data?.before.draft.source === comparison.data?.after.source
          }
          error={
            comparison.isError
              ? 'Could not load the draft and version. Close and try again.'
              : comparison.data && !comparison.data.before.etag
                ? 'Missing draft revision. Reload before restoring.'
                : save.isError
                  ? 'Could not restore. Review the refreshed draft before trying again.'
                  : undefined
          }
          onConfirm={() => {
            const pair = comparison.data;
            if (!pair?.before.etag) return;
            save.mutate(
              { etag: pair.before.etag, source: pair.after.source },
              {
                onSuccess: () => {
                  setResult(
                    `Restored v${restore} as a draft. Open the editor to review and publish.`,
                  );
                  setRestore(undefined);
                },
                onError: () => void comparison.refetch(),
              },
            );
          }}
        >
          <div className="max-h-[50vh] overflow-auto">
            {comparison.isFetching
              ? 'Loading changes…'
              : comparison.data && (
                  <DiffView
                    before={comparison.data.before.draft.source}
                    after={comparison.data.after.source}
                  />
                )}
          </div>
        </ConfirmDialog>
      )}
      {versionsQuery.isLoading ? (
        <div aria-busy="true">
          <p role="status" className="sr-only">
            Loading versions…
          </p>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : null}
      {versionsQuery.isError ? (
        <ErrorState
          message="Versions could not be loaded."
          code={versionsQuery.error instanceof ApiError ? versionsQuery.error.code : undefined}
          requestId={
            versionsQuery.error instanceof ApiError
              ? (versionsQuery.error.requestId ?? undefined)
              : undefined
          }
          onRetry={() => void versionsQuery.refetch()}
        />
      ) : null}
      {versionsQuery.data ? (
        <VersionList
          authorOf={(principal) => authorLabel(principal, names.nameOf)}
          onRestore={
            canRestore
              ? (n) => {
                  setResult('');
                  save.reset();
                  setRestore(n);
                }
              : undefined
          }
          versions={versions}
          hasMore={Boolean(versionsQuery.hasNextPage)}
          isLoadingMore={versionsQuery.isFetchingNextPage}
          onLoadMore={() => void versionsQuery.fetchNextPage()}
          onCompare={(v1, v2) => setComparing({ a: versionRef(v2), b: versionRef(v1) })}
        />
      ) : null}
      {options.length >= 2 ? (
        <form
          className="mt-6 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (fromValue && toValue && fromValue !== toValue) {
              setComparing({ a: fromValue, b: toValue });
            }
          }}
        >
          <div className="grid gap-1">
            <Label htmlFor="diff-from">Compare from</Label>
            <select
              className={nativeSelectClasses}
              id="diff-from"
              value={fromValue}
              onChange={(e) => setFrom(e.target.value)}
            >
              {options.map((option) => (
                <option key={option.ref} value={option.ref}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="diff-to">Compare to</Label>
            <select
              className={nativeSelectClasses}
              id="diff-to"
              value={toValue}
              onChange={(e) => setTo(e.target.value)}
            >
              {options.map((option) => (
                <option key={option.ref} value={option.ref}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" variant="secondary">
            Compare versions
          </Button>
        </form>
      ) : null}
      {comparing ? (
        <section aria-label={`Diff ${comparing.a} to ${comparing.b}`} className="mt-4 grid gap-3">
          <h2 className="font-semibold">
            Changes from {comparing.a} to {comparing.b}
          </h2>
          {diff.isLoading || sourceA.isLoading || sourceB.isLoading ? (
            <p role="status">Loading diff…</p>
          ) : null}
          {diff.isError ? <p role="alert">The diff could not be loaded.</p> : null}
          {diff.data ? (
            <DiffView diff={diff.data} before={sourceA.data?.source} after={sourceB.data?.source} />
          ) : null}
        </section>
      ) : null}
    </>
  );
}
