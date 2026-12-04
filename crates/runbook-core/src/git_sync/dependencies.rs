//! Validated private candidates for the native edition's Git transaction.
use super::*;
use crate::{
    catalog::SkillVersion,
    function_store::FunctionUpload,
    skills::{SkillFile, build_bundle},
};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GitDependencies {
    pub functions: BTreeMap<String, FunctionUpload>,
    pub skills: BTreeMap<String, GitSkillUpload>,
    /// Required for a batch containing function-bearing publications.
    pub function_policy_revision: Option<u64>,
    /// Set by the native authoring service for executable review candidates.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub runtime_review: bool,
    /// A staged batch without reviewed executable pins needs a fresh review.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blockers: Vec<GitPublicationBlocker>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GitSkillUpload {
    pub expected_head: Option<[u8; 32]>,
    pub version: SkillVersion,
    /// Paths inside the skill directory. Bytes match the version manifest.
    pub files: BTreeMap<String, Vec<u8>>,
}

impl GitDependencies {
    pub fn sizes(&self) -> impl Iterator<Item = usize> + '_ {
        self.functions.values().map(|f| f.source.len()).chain(
            self.skills
                .values()
                .flat_map(|s| s.files.values().map(Vec::len)),
        )
    }

    /// Stable across retries and review preparation. Head/policy expectations
    /// and generated IDs belong to the CAS, not the submitted Git position.
    pub fn manifest_digest(&self) -> GitResult<String> {
        let invalid = GitStoreError::Invalid("git_sync.invalid_dependency");
        validate_intake_size(self.sizes().count(), 0, self.sizes())?;
        let mut entries: BTreeMap<&str, (&str, String)> = BTreeMap::new();
        let mut functions = BTreeSet::new();
        let mut skills = BTreeSet::new();
        for (path, upload) in &self.functions {
            if !runbook_spec::functions::function_path(path).is_some_and(
                |(canonical, name, family)| {
                    canonical == path && name == upload.entry.name && family == upload.entry.family
                },
            ) || upload.entry.reference.as_ref() != Some(path)
                || !functions.insert(&upload.entry.name)
                || runbook_spec::functions::source_digest(&upload.source)
                    != upload.entry.version.digest
            {
                return Err(invalid);
            }
            entries.insert(
                path.as_str(),
                ("function", upload.entry.version.digest.clone()),
            );
        }
        for (path, upload) in &self.skills {
            if !path.split('/').all(safe_component)
                || path.len() > 4096
                || path.contains([':', '?', '#', '%'])
                || upload.version.provenance.reference.as_deref().map(relative) != Some(path)
                || !skills.insert(&upload.version.name)
                || entries.contains_key(path.as_str())
            {
                return Err(invalid);
            }
            let files = upload
                .files
                .iter()
                .map(|(path, content)| SkillFile {
                    path: path.clone(),
                    content: content.clone(),
                })
                .collect::<Vec<_>>();
            let bundle =
                build_bundle(&files, GIT_SYNC_MAX_SOURCE_BYTES as u64).map_err(|_| invalid)?;
            if bundle.hash != upload.version.hash
                || bundle.name != upload.version.name
                || bundle.description != upload.version.description
                || bundle.manifest != upload.version.manifest
            {
                return Err(invalid);
            }
            entries.insert(path.as_str(), ("skill", hex(&bundle.hash)));
        }
        for path in entries.keys() {
            if path
                .match_indices('/')
                .any(|(i, _)| entries.contains_key(&path[..i]))
            {
                return Err(invalid);
            }
        }
        Ok(git_digest(
            &serde_json::to_vec(&entries).map_err(|_| invalid)?,
        ))
    }

    /// Bind exact dependency bytes to Git position and request replay before
    /// attempting review creation. Candidate validation runs only on new intake.
    pub fn bind(
        &self,
        command: &mut GitProjectCommand,
        replay: &mut RequestReplay,
    ) -> GitResult<()> {
        let GitProjectCommand::Submit { submission, .. } = command else {
            return Err(GitStoreError::Invalid(
                "git_sync.invalid_dependency_command",
            ));
        };
        validate_intake_size(
            submission
                .manifest
                .files
                .len()
                .saturating_add(self.sizes().count()),
            0,
            self.sizes(),
        )?;
        let digest = self.manifest_digest()?;
        submission.manifest.dependency_digest = Some(digest.clone());
        replay.payload = serde_json::json!([replay.payload, digest]);
        Ok(())
    }

    pub fn validate_local_skills(&self, plan: &GitPushPlan) -> GitResult<()> {
        let invalid = GitStoreError::Invalid("git_sync.skill_manifest_required");
        let mut used = BTreeSet::new();
        for prepared in plan
            .items
            .iter()
            .filter_map(|item| item.publication.as_ref())
        {
            let spec = runbook_spec::parse(&prepared.source).map_err(|_| invalid)?;
            for (reference, hash) in &prepared.pins.skills {
                let authored = spec.source_json()["spec"]["skills"]
                    .get(reference)
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(reference);
                if authored.starts_with("skill://") {
                    continue;
                }
                let path = relative(authored);
                if self
                    .skills
                    .get(path)
                    .is_none_or(|upload| &upload.version.hash != hash)
                {
                    return Err(invalid);
                }
                used.insert(path.to_owned());
            }
        }
        if used.len() != self.skills.len() {
            return Err(invalid);
        }
        Ok(())
    }

    pub fn validate_plan(&self, plan: &GitPushPlan) -> GitResult<()> {
        validate_intake_size(
            plan.items.len().saturating_add(self.sizes().count()),
            0,
            plan.items
                .iter()
                .filter_map(|i| i.publication.as_ref().map(|p| p.source.len()))
                .chain(self.sizes()),
        )?;
        let invalid = GitStoreError::Invalid("git_sync.invalid_dependency");
        self.manifest_digest()?;
        let mut used_functions = BTreeSet::new();
        let mut used_skills = BTreeSet::new();
        for prepared in plan
            .items
            .iter()
            .filter_map(|item| item.publication.as_ref())
        {
            let function_publication =
                crate::function_store::is_function_publication(&prepared.source);
            if function_publication
                && (self.function_policy_revision.is_none()
                    || self.function_policy_revision != prepared.function_policy_revision)
            {
                return Err(invalid);
            }
            if prepared.snapshot.is_empty() {
                if !function_publication || !self.runtime_review || self.blockers.is_empty() {
                    return Err(invalid);
                }
                // The static compiler validated the source, but deliberately
                // emitted no executable snapshot without reviewed pins.
                let source = runbook_spec::parse(&prepared.source).map_err(|_| invalid)?;
                for path in source
                    .function_references()
                    .into_iter()
                    .flat_map(|m| m.values())
                {
                    let path = path
                        .as_str()
                        .and_then(runbook_spec::functions::function_path)
                        .map(|(path, _, _)| path)
                        .ok_or(invalid)?;
                    if !self.functions.contains_key(path) {
                        return Err(invalid);
                    }
                    used_functions.insert(path.to_owned());
                }
                for (reference, hash) in &prepared.pins.skills {
                    let target = source.source_json()["spec"]["skills"]
                        .get(reference)
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or(reference);
                    if !target.starts_with("skill://") {
                        let path = relative(target);
                        if self
                            .skills
                            .get(path)
                            .is_none_or(|candidate| &candidate.version.hash != hash)
                        {
                            return Err(invalid);
                        }
                        used_skills.insert(path.to_owned());
                    }
                }
                continue;
            }
            let compiled = runbook_spec::restore(&prepared.snapshot).map_err(|_| invalid)?;
            let ir = compiled.ir();
            for path in ir.functions.values() {
                let (path, _, _) = runbook_spec::functions::function_path(path).ok_or(invalid)?;
                if !self.functions.contains_key(path) {
                    return Err(invalid);
                }
                used_functions.insert(path.to_owned());
            }
            for (_, task) in ir.function_feature_tasks() {
                if let Some(runbook_spec::functions::FunctionSource::Library { alias, version }) =
                    task.function.as_ref().map(|f| &f.source)
                {
                    let path = ir.functions.get(alias).ok_or(invalid)?;
                    let upload = self.functions.get(relative(path)).ok_or(invalid)?;
                    let expected = upload
                        .expected_head
                        .as_ref()
                        .filter(|h| h.digest == upload.entry.version.digest)
                        .unwrap_or(&upload.entry.version);
                    if version.as_ref() != Some(expected) {
                        return Err(invalid);
                    }
                }
            }
            for (reference, hash) in compiled.skill_hashes() {
                let target = ir.skills.get(reference).unwrap_or(reference);
                if target.starts_with("skill://") {
                    continue;
                }
                let path = relative(target);
                if self
                    .skills
                    .get(path)
                    .is_none_or(|candidate| &candidate.version.hash != hash)
                {
                    return Err(invalid);
                }
                used_skills.insert(path.to_owned());
            }
        }
        if self.functions.len() != used_functions.len() || self.skills.len() != used_skills.len() {
            return Err(invalid);
        }
        Ok(())
    }
}

fn relative(path: &str) -> &str {
    path.strip_prefix("./").unwrap_or(path)
}
