use super::proposals::Checkout;
use super::read_regular_file;
use crate::skill::{BundleEntryKind as Kind, walk_bundle};
use base64::{Engine, engine::general_purpose::STANDARD};
use runbook_core::authoring::hex;
use runbook_core::skills::{build_bundle, validate_path};
use runbook_model::{
    GIT_SYNC_MAX_ITEMS, GIT_SYNC_MAX_SOURCE_BYTES, function::MAX_LIBRARY_SOURCE_BYTES,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub(super) type Result<T> = std::result::Result<T, String>;

pub(super) enum Tree<'a> {
    Local(&'a Path, Option<&'a crate::credstore::StateDir>),
    Git(&'a Checkout, &'a str),
}

impl Tree<'_> {
    fn entries(&self, dir: &str) -> Result<Vec<(String, Kind)>> {
        match self {
            Self::Git(checkout, commit) => checkout.entries(commit, dir),
            Self::Local(root, _) => {
                let dir = local_path(root, dir, Kind::Directory)?;
                std::fs::read_dir(&dir)
                    .map_err(|e| format!("{}: {e}", dir.display()))?
                    .map(|entry| {
                        let entry = entry.map_err(|e| e.to_string())?;
                        let kind = entry.file_type().map_err(|e| e.to_string())?;
                        let name = entry
                            .file_name()
                            .into_string()
                            .map_err(|_| "expected a UTF-8 filename")?;
                        Ok((
                            name,
                            if kind.is_dir() {
                                Kind::Directory
                            } else if kind.is_file() {
                                Kind::File
                            } else {
                                Kind::Unsupported
                            },
                        ))
                    })
                    .collect()
            }
        }
    }

    fn read(&self, path: &str, limit: usize) -> Result<Vec<u8>> {
        match self {
            Self::Git(checkout, commit) => checkout.read_file(commit, path, limit),
            Self::Local(root, store) => {
                let path = local_path(root, path, Kind::File)?;
                if let Some(store) = store {
                    store.refuse_inside(&path)?;
                }
                read_regular_file(&path, limit)
            }
        }
    }

    pub(super) fn sources(&self) -> Result<(Vec<(String, String)>, bool)> {
        let mut entries = self.entries("")?;
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        let mut files = Vec::new();
        let mut budget = Budget::default();
        let mut function_files = false;
        for (name, kind) in entries {
            let extension = Path::new(&name).extension().and_then(|e| e.to_str());
            if matches!(extension, Some("py" | "ts")) && kind != Kind::Directory {
                function_files = true;
            }
            if !matches!(extension, Some("yaml" | "yml")) {
                continue;
            }
            if kind == Kind::Directory && matches!(self, Self::Local(..)) {
                continue;
            }
            validate_path(&name).map_err(|e| format!("{name}: {}", e.code()))?;
            let bytes = budget.read(self, &name, GIT_SYNC_MAX_SOURCE_BYTES)?;
            let source =
                String::from_utf8(bytes).map_err(|_| format!("{name}: expected UTF-8 YAML"))?;
            let path = match self {
                Self::Git(..) => name,
                Self::Local(root, _) => root.join(name).to_string_lossy().into_owned(),
            };
            files.push((path, source));
        }
        Ok((files, function_files))
    }
}

fn local_path(root: &Path, path: &str, kind: Kind) -> Result<std::path::PathBuf> {
    let verify = |path: &Path, kind| {
        let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if (kind == Kind::Directory && meta.is_dir()) || (kind == Kind::File && meta.is_file()) {
            Ok(())
        } else {
            Err(format!(
                "{}: expected a regular file or directory; symlinks are forbidden",
                path.display()
            ))
        }
    };
    verify(root, Kind::Directory)?;
    let mut resolved = root.to_owned();
    let mut parts = path.split('/').filter(|part| !part.is_empty()).peekable();
    while let Some(part) = parts.next() {
        resolved.push(part);
        verify(
            &resolved,
            if parts.peek().is_some() {
                Kind::Directory
            } else {
                kind
            },
        )?;
    }
    Ok(resolved)
}

#[derive(Default)]
struct Budget {
    files: usize,
    bytes: usize,
}

impl Budget {
    fn read(&mut self, tree: &Tree<'_>, path: &str, limit: usize) -> Result<Vec<u8>> {
        if self.files == GIT_SYNC_MAX_ITEMS {
            return Err("project exceeds the Git sync file limit".into());
        }
        let limit = limit.min(GIT_SYNC_MAX_SOURCE_BYTES - self.bytes);
        let bytes = tree.read(path, limit)?;
        self.files += 1;
        self.bytes += bytes.len();
        Ok(bytes)
    }
}

struct Reference<'a> {
    file: &'a str,
    at: String,
    function: bool,
}

impl<'a> ReferenceManifest<'a> {
    // Keep owned normalized targets paired with the originating source. Skill
    // aliases are collected only when a task uses them, as in binding selection.
    pub(super) fn collect(files: &'a [(String, String)]) -> Self {
        let mut manifest = ReferenceManifest::default();
        for (file, source) in files {
            let Ok(spec) = runbook_spec::parse(source) else {
                continue;
            };
            manifest.uses_functions |= spec.function_feature_path().is_some();
            for (alias, reference) in spec.function_references().into_iter().flatten() {
                if let Some(path) = reference.as_str() {
                    manifest.add(
                        path,
                        Reference {
                            file,
                            at: format!("function alias {alias}"),
                            function: true,
                        },
                    );
                }
            }
            if let Ok(ir) = runbook_spec::normalize(&spec) {
                for (node, task) in ir.tasks() {
                    for alias in &task.skills {
                        if alias.starts_with("skill://") {
                            continue;
                        }
                        if let Some(path) = ir
                            .skills
                            .get(alias)
                            .filter(|path| !path.starts_with("skill://"))
                        {
                            manifest.add(
                                path,
                                Reference {
                                    file,
                                    at: format!("{} (skill {alias})", node.source_path),
                                    function: false,
                                },
                            );
                        }
                    }
                }
            }
        }
        manifest
    }
}

#[derive(Default)]
pub(super) struct ReferenceManifest<'a> {
    paths: BTreeMap<(String, bool), Reference<'a>>,
    pub(super) uses_functions: bool,
}

impl<'a> ReferenceManifest<'a> {
    fn add(&mut self, path: &str, reference: Reference<'a>) {
        let path = path.strip_prefix("./").unwrap_or(path).to_owned();
        self.paths
            .entry((path, reference.function))
            .or_insert(reference);
    }

    pub(super) fn needs_discovery(&self) -> bool {
        self.uses_functions || !self.paths.is_empty()
    }

    pub(super) fn manifest(
        &self,
        tree: &Tree<'_>,
        files: &[(String, String)],
    ) -> Result<Vec<Value>> {
        let mut budget = Budget {
            files: files.len(),
            bytes: files.iter().map(|(_, source)| source.len()).sum(),
        };
        let mut names = BTreeSet::new();
        let mut previous: Vec<&str> = Vec::new();
        self.paths
            .iter()
            .map(|((path, _), reference)| {
                let result = (|| -> Result<Value> {
                    validate_project_path(path)?;
                    if previous.iter().any(|prior| {
                        path == prior
                            || path
                                .strip_prefix(prior)
                                .is_some_and(|suffix| suffix.starts_with('/'))
                    }) {
                        return Err("overlapping dependency paths".into());
                    }
                    previous.push(path);
                    let (name, entry) = if reference.function {
                        let (_, name, _) = runbook_spec::functions::function_path(path)
                            .ok_or("expected a project-relative .py or .ts function path")?;
                        if !runbook_core::function_store::valid_identity(name) {
                            return Err("invalid function library name".into());
                        }
                        let bytes = budget.read(tree, path, MAX_LIBRARY_SOURCE_BYTES)?;
                        let source = String::from_utf8(bytes)
                            .map_err(|_| "expected UTF-8 function source")?;
                        (
                            name.to_owned(),
                            json!({"kind":"function","path":path,
                        "digest":runbook_spec::functions::source_digest(&source),"source":source}),
                        )
                    } else {
                        skill(tree, path, &mut budget)?
                    };
                    if !names.insert((reference.function, name)) {
                        return Err("multiple paths provide the same library name".into());
                    }
                    Ok(entry)
                })();
                result.map_err(|e| format!("{}: {}: {path}: {e}", reference.file, reference.at))
            })
            .collect()
    }
}

pub(super) fn validate_project_path(path: &str) -> Result<()> {
    if path.is_empty()
        || path.len() > 4096
        || path.contains(['\\', ':', '?', '#', '%'])
        || path.chars().any(char::is_control)
        || path
            .split('/')
            .any(|part| matches!(part, "" | "." | "..") || part.eq_ignore_ascii_case(".git"))
    {
        return Err("expected a normalized project-relative path".into());
    }
    Ok(())
}

fn skill(tree: &Tree<'_>, path: &str, budget: &mut Budget) -> Result<(String, Value)> {
    let entry_path = |relative: &str| -> Result<String> {
        let path = if relative.is_empty() {
            path.to_owned()
        } else {
            format!("{path}/{relative}")
        };
        validate_project_path(&path)?;
        Ok(path)
    };
    let files = walk_bundle(
        |relative| tree.entries(&entry_path(relative)?),
        |relative| budget.read(tree, &entry_path(relative)?, GIT_SYNC_MAX_SOURCE_BYTES),
    )?;
    let bundle = build_bundle(&files, GIT_SYNC_MAX_SOURCE_BYTES as u64).map_err(|e| e.code())?;
    if Some(bundle.name.as_str()) != path.rsplit('/').next() {
        return Err("SKILL.md name must match the skill directory name".into());
    }
    let files: Vec<_> = files
        .into_iter()
        .map(|file| json!({"path":file.path,"content":STANDARD.encode(file.content)}))
        .collect();
    Ok((
        bundle.name,
        json!({"kind":"skill","path":path,"digest":hex(&bundle.hash),"files":files}),
    ))
}
