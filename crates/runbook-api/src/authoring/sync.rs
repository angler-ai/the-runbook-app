//! `POST /v1/projects/{p}/sync` (2026-11-17): a repository folder's
//! runbooks published as one batch, the open-source path of PRD §12 that
//! `runbook sync push` drives from CI. Every file is compiled first; one
//! error refuses the batch (422 `sync.invalid`, each file's errors listed)
//! and nothing changes. A dry run reports what would change.
use super::*;
use runbook_core::{authoring::SyncOp, git_sync::*};

pub(super) enum SyncPlan {
    /// A dry run's report, or a refusal: answered without a commit.
    Answer(StoredResponse),
    Commit(AuthoringCommand),
}

struct CompiledFolder {
    existing: BTreeMap<String, RunbookRecord>,
    ops: Vec<SyncOp>,
    archive: Vec<(String, RunbookId)>,
}

/// The batch's `index`-th fresh ID: stable for one request (`new_id`) and
/// distinct per index, in the 26-character form IDs take.
fn nth_id(prefix: &str, new_id: &str, index: usize) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(b"runbook.sync.v1\0");
    hash.update(new_id.as_bytes());
    hash.update(b"\0");
    hash.update(index.to_be_bytes());
    let digest = hash.finalize();
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    let mut number = u128::from_be_bytes(bytes);
    let mut encoded = [b'0'; 26];
    for byte in encoded.iter_mut().rev() {
        *byte = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[(number & 31) as usize];
        number >>= 5;
    }
    format!(
        "{prefix}{}",
        std::str::from_utf8(&encoded).expect("base32 is ASCII")
    )
}

fn file_error(code: &str, message: &str) -> Diagnostic {
    Diagnostic {
        path: "/metadata/id".into(),
        code: code.into(),
        message: message.into(),
        line: None,
        column: None,
    }
}

impl<D: DirectoryOperations, C: CredentialStore, F: AuthoringFactory> AuthoringService<D, C, F> {
    pub(super) async fn sync_plan(
        &self,
        r: &Request,
        s: &DirectorySnapshot,
        project: &ProjectId,
        store: &F::Store,
    ) -> Result<SyncPlan, Error> {
        let b: SyncRequest = parse(r, &r.body)?;
        validate_position(r, &b)?;
        git_sync::validate_observations(r, &b)?;
        let CompiledFolder { ops, archive, .. } =
            self.compile_folder(r, s, project, store, &b, None).await?;
        if b.dry_run {
            let selectors = ops
                .iter()
                .filter(|op| op.create.is_none() && !op.adopt)
                .map(|op| (op.runbook_id.clone(), None))
                .collect::<Vec<_>>();
            let latest = store
                .catalog()
                .numbered_snapshots(&selectors)
                .await
                .map_err(|e| store_error(r, e))?;
            let mut runbooks = vec![];
            for op in &ops {
                let action = if op.create.is_some() {
                    "create"
                } else if op.adopt {
                    "adopt"
                } else if latest
                    .get(&(op.runbook_id.clone(), None))
                    .is_some_and(|version| version.semantic_hash == op.prepared.semantic_hash)
                {
                    "unchanged"
                } else {
                    "update"
                };
                runbooks.push(SyncRunbookView {
                    warnings: op.prepared.warnings.clone(),
                    path: Some(op.path.clone()),
                    slug: op.slug.clone(),
                    runbook_id: op.create.is_none().then(|| op.runbook_id.clone()),
                    action: action.into(),
                    runbook_version: None,
                    runbook_version_id: None,
                });
            }
            runbooks.extend(archive.iter().map(|(slug, id)| SyncRunbookView {
                warnings: Vec::new(),
                path: None,
                slug: slug.clone(),
                runbook_id: Some(id.clone()),
                action: "archive".into(),
                runbook_version: None,
                runbook_version_id: None,
            }));
            return Ok(SyncPlan::Answer(response(
                200,
                json!(SyncView {
                    dry_run: true,
                    commit_sha: b.commit_sha,
                    branch: b.branch,
                    runbooks,
                    state: None,
                    batch_id: None,
                    review_url: None,
                }),
            )));
        }

        // Snapshots are immutable, content-addressed blobs: stored before
        // the commit, like a single publish.
        let catalog = store.catalog();
        for op in &ops {
            catalog
                .put(
                    BlobKey::Shared {
                        hash: op.prepared.snapshot_digest,
                    },
                    &op.prepared.snapshot,
                )
                .await
                .map_err(|e| store_error(r, e))?;
        }
        Ok(SyncPlan::Commit(AuthoringCommand::Sync {
            ops,
            archive,
            branch: b.branch,
            commit_sha: b.commit_sha,
        }))
    }

    async fn compile_folder(
        &self,
        r: &Request,
        s: &DirectorySnapshot,
        project: &ProjectId,
        store: &F::Store,
        b: &SyncRequest,
        planning: Option<&git_dependencies::Planning>,
    ) -> Result<CompiledFolder, Error> {
        let records = store
            .catalog_runbooks()
            .await
            .map_err(|e| store_error(r, e))?;
        let mut facts = if b.files.is_empty() {
            None
        } else {
            Some(self.compile_facts(r, s, project, store).await?)
        };
        if let (Some(facts), Some(planning)) = (&mut facts, planning) {
            facts.add_git_skills(&planning.dependencies);
        }
        let references: Vec<_> = b
            .files
            .iter()
            .map(|file| runbook_core::calls::source_call_references(&file.source))
            .collect();
        let call_targets = runbook_core::calls::resolve_call_targets(
            store.catalog(),
            &records,
            references.iter().flatten().cloned(),
        )
        .await
        .map_err(|e| store_error(r, e))?;
        let existing: BTreeMap<String, RunbookRecord> = records
            .into_iter()
            .map(|record| (record.slug.clone(), record))
            .collect();

        let mut failures: Vec<SyncFileErrors> = vec![];
        let mut seen: BTreeMap<String, String> = BTreeMap::new();
        let mut ops: Vec<SyncOp> = vec![];
        for (index, file) in b.files.iter().enumerate() {
            if file.path.is_empty()
                || file.path.len() > 1024
                || file.path.chars().any(char::is_control)
            {
                return Err(error(r, 422, "request.invalid"));
            }
            self.source_limit(r, &file.source)?;
            self.publication_format(r, &file.source)?;
            let slug = match creation_slug(
                r,
                &CreateRunbookRequest {
                    source: file.source.clone(),
                    slug: None,
                },
            ) {
                Ok(slug) => slug,
                Err(e) => {
                    let code = e.body["code"].as_str().unwrap_or("runbook.slug_required");
                    failures.push(SyncFileErrors {
                        path: file.path.clone(),
                        errors: vec![file_error(
                            code,
                            "metadata.id must name the runbook (its slug)",
                        )],
                    });
                    continue;
                }
            };
            if let Some(first) = seen.insert(slug.clone(), file.path.clone()) {
                failures.push(SyncFileErrors {
                    path: file.path.clone(),
                    errors: vec![file_error(
                        "sync.duplicate_slug",
                        &format!("{first} has the same metadata.id"),
                    )],
                });
                continue;
            }
            let mut context = facts
                .as_ref()
                .expect("nonempty folder")
                .context(r, &file.source)?;
            context.runbooks = references[index]
                .iter()
                .filter_map(|(slug, version)| {
                    let key = runbook_spec::calls::call_key(slug, *version);
                    let resolution = call_targets.get(&key)?.clone();
                    Some((key, resolution))
                })
                .collect();
            let version_id = parse_id(r, &nth_id("rbv_", &r.new_id, index))?;
            let compiled = if let Some(planning) = planning
                && crate::authoring::functions::source_uses_functions(&file.source)
            {
                planning
                    .compile(
                        r,
                        file,
                        &slug,
                        context,
                        version_id,
                        self.function_registry.as_ref(),
                        project,
                    )
                    .await?
            } else {
                runbook_core::publish::prepare(&slug, &file.source, &context, version_id)
            };
            let prepared = match compiled {
                Ok(prepared) => prepared,
                Err(errors) => {
                    failures.push(SyncFileErrors {
                        path: file.path.clone(),
                        errors,
                    });
                    continue;
                }
            };
            let (runbook_id, create, adopt) = match existing.get(&slug) {
                Some(record) => (
                    record.runbook_id.clone(),
                    None,
                    record.origin == RunbookOrigin::Ui,
                ),
                None => {
                    let runbook_id: RunbookId = parse_id(r, &nth_id("rb_", &r.new_id, index))?;
                    let record = RunbookRecord {
                        runbook_id: runbook_id.clone(),
                        slug: slug.clone(),
                        origin: RunbookOrigin::Git,
                        archived: false,
                    };
                    (runbook_id, Some(record), false)
                }
            };
            ops.push(SyncOp {
                path: file.path.clone(),
                slug,
                runbook_id,
                create,
                adopt,
                prepared: Box::new(prepared),
            });
        }
        if !failures.is_empty() {
            let mut e = error(r, 422, "sync.invalid");
            e.body["files"] = json!(failures);
            return Err(e);
        }
        let archive: Vec<(String, RunbookId)> = if b.prune {
            existing
                .values()
                .filter(|record| {
                    record.origin == RunbookOrigin::Git
                        && !record.archived
                        && !seen.contains_key(&record.slug)
                })
                .map(|record| (record.slug.clone(), record.runbook_id.clone()))
                .collect()
        } else {
            vec![]
        };

        Ok(CompiledFolder {
            existing,
            ops,
            archive,
        })
    }
}

pub(super) fn validate_position(r: &Request, b: &SyncRequest) -> Result<(), Error> {
    if b.files.len() > SYNC_MAX_FILES {
        return Err(error(r, 422, "sync.too_many_files"));
    }
    let invalid = |value: &Option<String>| {
        value
            .as_deref()
            .is_some_and(|v| v.is_empty() || v.len() > 255 || v.chars().any(char::is_control))
    };
    if invalid(&b.commit_sha) || invalid(&b.branch) {
        return Err(error(r, 422, "request.invalid"));
    }
    Ok(())
}

impl<D: DirectoryOperations, C: CredentialStore, F: GitSyncFactory> AuthoringService<D, C, F> {
    pub(super) async fn git_push_plan(
        &self,
        r: &Request,
        s: &DirectorySnapshot,
        project: &ProjectId,
        store: &F::Store,
        b: &SyncRequest,
        planning: Option<&git_dependencies::Planning>,
    ) -> Result<GitPushPlan, Error> {
        let policy = self
            .factory
            .git_policy(&s.org_id)
            .await
            .map_err(|e| git_sync::git_error_response(r, e))?;
        let CompiledFolder {
            existing,
            ops,
            archive,
        } = self
            .compile_folder(r, s, project, store, b, planning)
            .await?;
        validate_intake_size(
            ops.len(),
            archive.len(),
            b.files.iter().map(|f| f.source.len()),
        )
        .map_err(|e| git_sync::git_error_response(r, e))?;
        let ids: Vec<_> = ops
            .iter()
            .filter(|op| op.create.is_none())
            .map(|op| op.runbook_id.clone())
            .chain(archive.iter().map(|(_, id)| id.clone()))
            .collect();
        let mut captured = store
            .git_folder_baseline(&ids)
            .await
            .map_err(|e| git_sync::git_error_response(r, e))?;
        let mut baseline = GitCatalogBaseline {
            slugs: BTreeMap::new(),
            prune_set: b.prune.then(|| {
                existing
                    .values()
                    .filter(|record| record.origin == RunbookOrigin::Git && !record.archived)
                    .map(|record| (record.slug.clone(), record.runbook_id.clone()))
                    .collect()
            }),
        };
        let mut items = Vec::with_capacity(ops.len() + archive.len());
        for op in ops {
            let (facts, prior, action) = if let Some(record) = existing.get(&op.slug) {
                let GitBaselineEntry {
                    facts,
                    semantic_hash,
                    source,
                } = take_baseline(r, &mut captured, record)?;
                let action = if op.adopt {
                    GitSyncAction::Adopt
                } else if facts.archived {
                    GitSyncAction::Restore
                } else if semantic_hash == Some(op.prepared.semantic_hash) {
                    GitSyncAction::Unchanged
                } else {
                    GitSyncAction::Update
                };
                (Some(facts), Some(source), action)
            } else {
                (None, None, GitSyncAction::Create)
            };
            baseline.slugs.insert(op.slug.clone(), facts);
            items.push(GitPlannedItem {
                item_id: parse_id(r, &nth_id("gsi_", &r.new_id, items.len()))?,
                slug: op.slug,
                path: Some(op.path),
                action,
                runbook_id: op.runbook_id,
                publication: Some(op.prepared),
                baseline_source: prior,
            });
        }
        for (slug, runbook_id) in archive {
            let GitBaselineEntry { facts, source, .. } =
                take_baseline(r, &mut captured, &existing[&slug])?;
            baseline.slugs.insert(slug.clone(), Some(facts));
            items.push(GitPlannedItem {
                item_id: parse_id(r, &nth_id("gsi_", &r.new_id, items.len()))?,
                slug,
                path: None,
                action: GitSyncAction::Archive,
                runbook_id,
                publication: None,
                baseline_source: Some(source),
            });
        }
        Ok(GitPushPlan {
            batch_id: parse_id(r, &format!("gsb_{}", r.new_id))?,
            policy_revision: policy.revision,
            baseline,
            items,
        })
    }
}

fn take_baseline(
    r: &Request,
    captured: &mut BTreeMap<RunbookId, GitBaselineEntry>,
    record: &RunbookRecord,
) -> Result<GitBaselineEntry, Error> {
    captured
        .remove(&record.runbook_id)
        .filter(|entry| {
            entry.facts.origin == record.origin && entry.facts.archived == record.archived
        })
        .ok_or_else(|| error(r, 409, git_error::BASE_CHANGED))
}

#[cfg(test)]
mod tests {
    use super::nth_id;

    #[test]
    fn batch_ids_are_stable_distinct_and_well_formed() {
        let a = nth_id("rbv_", "01JABCDEFGHJKMNPQRSTVWXYZ4", 0);
        assert_eq!(a, nth_id("rbv_", "01JABCDEFGHJKMNPQRSTVWXYZ4", 0));
        assert_ne!(a, nth_id("rbv_", "01JABCDEFGHJKMNPQRSTVWXYZ4", 1));
        assert!(
            a.parse::<runbook_model::VersionId>().is_ok(),
            "{a} parses as a version ID"
        );
        assert!(
            nth_id("rb_", "x", 7)
                .parse::<runbook_model::RunbookId>()
                .is_ok()
        );
    }
}
