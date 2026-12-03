//! Anthropic runner §6.6: `spec.vaults`, the Anthropic vaults a runbook's
//! Anthropic steps use, and the publish checks against the vault directory
//! the runner sends with each Anthropic agent's ceiling.
use runbook_model::{
    AgentCeiling, AgentDirectoryEntry, AgentStatus, AnthropicVaultEntry, RunnerKind,
};
use runbook_spec::{CompileContext, Diagnostic, compile, parse};
use serde_json::{Value, json};

fn vault(name: &str, keys: &[&str]) -> AnthropicVaultEntry {
    AnthropicVaultEntry {
        name: name.into(),
        keys: keys.iter().map(|k| (*k).to_owned()).collect(),
    }
}

fn agent(
    kind: Option<RunnerKind>,
    vaults: Option<Vec<AnthropicVaultEntry>>,
) -> AgentDirectoryEntry {
    AgentDirectoryEntry {
        agent_id: "agt_1".into(),
        name: "researcher".into(),
        project_id: "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV".parse().unwrap(),
        group_id: "rg_01ARZ3NDEKTSV4RRFFQ69G5FAV".parse().unwrap(),
        status: AgentStatus::Active,
        version_id: "agt_1_v1".into(),
        ceiling: AgentCeiling {
            runner_kind: kind,
            profiles: vec!["fast".into()],
            profile_models: Default::default(),
            max_cost_usd: 1.0,
            max_tokens: 200_000,
            timeout_s: 900,
            credentials: vec![],
            tools: vec![],
            hosts: vec![],
            anthropic_vaults: vaults,
        },
    }
}

fn context(entry: Option<AgentDirectoryEntry>) -> CompileContext {
    CompileContext {
        agents: entry.map(|e| [(e.name.clone(), e)].into()),
        ..Default::default()
    }
}

fn document(vaults: Option<Value>) -> runbook_spec::Spec {
    let mut spec = json!({"steps": [
        {"id":"research","title":"Research","actor":"agent","agent":{"name":"researcher"}}
    ]});
    if let Some(v) = vaults {
        spec["vaults"] = v;
    }
    parse(
        &json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"test","title":"Test"},"spec":spec})
        .to_string(),
    )
    .unwrap()
}

fn errors(spec: &runbook_spec::Spec, ctx: &CompileContext) -> Vec<Diagnostic> {
    compile(spec, ctx).err().unwrap_or_default()
}

fn found(d: &[Diagnostic]) -> Vec<(&str, &str)> {
    d.iter()
        .map(|e| (e.code.as_str(), e.path.as_str()))
        .collect()
}

fn directory() -> Vec<AnthropicVaultEntry> {
    vec![
        vault("default", &["https://mcp.example.com/mcp", "GITHUB_TOKEN"]),
        vault("marketing-prod", &["https://ads.example.com/mcp"]),
    ]
}

#[test]
fn vaults_field_parses_and_validates_names() {
    let ctx = context(None);
    let compiled = compile(
        &document(Some(json!(["default", "marketing-prod", "a1"]))),
        &ctx,
    )
    .unwrap();
    assert_eq!(compiled.ir().vaults, ["default", "marketing-prod", "a1"]);
    let omitted = compile(&document(None), &ctx).unwrap();
    assert!(omitted.ir().vaults.is_empty());
    // A runbook without vaults hashes as it did before the key existed.
    assert_eq!(
        serde_json::to_value(omitted.ir()).unwrap().get("vaults"),
        None
    );
    assert_ne!(compiled.hash(), omitted.hash());
    // The published version carries them (publish resolves agents, so it
    // compiles with a directory).
    let native = context(Some(agent(None, None)));
    let published = compile(&document(Some(json!(["default", "a1"]))), &native).unwrap();
    let restored = runbook_spec::restore(published.snapshot_bytes()).unwrap();
    assert_eq!(restored.ir().vaults, ["default", "a1"]);
    assert_eq!(restored.hash(), published.hash());

    for (value, code, path) in [
        (
            json!(["Default"]),
            "spec.vault_invalid_name",
            "/spec/vaults/0",
        ),
        (
            json!(["ok", "under_score"]),
            "spec.vault_invalid_name",
            "/spec/vaults/1",
        ),
        (json!([""]), "spec.vault_invalid_name", "/spec/vaults/0"),
        (
            json!(["a".repeat(41)]),
            "spec.vault_invalid_name",
            "/spec/vaults/0",
        ),
        (
            json!(["default", "default"]),
            "spec.vault_duplicate",
            "/spec/vaults/1",
        ),
        (json!("default"), "spec.invalid_shape", "/spec/vaults"),
        (json!([1]), "spec.invalid_shape", "/spec/vaults/0"),
        (
            json!(["a", "b", "c", "d", "e", "f", "g", "h", "i"]),
            "spec.limit_exceeded",
            "/spec/vaults",
        ),
    ] {
        let d = errors(&document(Some(value.clone())), &ctx);
        assert_eq!(found(&d), [(code, path)], "{value}");
    }
    let forty = "a".repeat(40);
    assert!(compile(&document(Some(json!([forty]))), &ctx).is_ok());
    // An empty list is the same as leaving the key out.
    let empty = compile(&document(Some(json!([]))), &ctx).unwrap();
    assert_eq!(empty.hash(), omitted.hash());
}

#[test]
fn unknown_vault_fails_publish() {
    let anthropic = context(Some(agent(Some(RunnerKind::Anthropic), Some(directory()))));
    let spec = document(Some(json!(["default", "finance"])));
    let d = errors(&spec, &anthropic);
    assert_eq!(found(&d), [("spec.vault_unknown", "/spec/vaults/1")]);
    assert_eq!(
        d[0].message.as_deref(),
        Some(
            "No Anthropic vault named 'finance' in this project (vaults: default, marketing-prod)."
        )
    );
    let published = compile(&document(Some(json!(["marketing-prod"]))), &anthropic).unwrap();
    let restored = runbook_spec::restore(published.snapshot_bytes()).unwrap();
    assert_eq!(restored.ir().vaults, ["marketing-prod"]);
    // `default` is created on first use, so it never needs to exist yet.
    let empty = context(Some(agent(Some(RunnerKind::Anthropic), Some(vec![]))));
    assert!(compile(&document(Some(json!(["default"]))), &empty).is_ok());
    assert!(compile(&document(None), &empty).is_ok());
    // Without a vault directory (an older runner) the runner checks at claim.
    let unknown = context(Some(agent(Some(RunnerKind::Anthropic), None)));
    assert!(compile(&spec, &unknown).is_ok());
    // Native agents don't use Anthropic vaults.
    let native = context(Some(agent(None, Some(directory()))));
    assert!(compile(&spec, &native).is_ok());
    // Offline validation (no agent directory) checks syntax only.
    assert!(compile(&spec, &context(None)).is_ok());
}

#[test]
fn vault_key_clash_fails_publish() {
    let mut vaults = directory();
    vaults.push(vault("shared", &["GITHUB_TOKEN", "OTHER"]));
    let anthropic = context(Some(agent(Some(RunnerKind::Anthropic), Some(vaults))));
    let d = errors(&document(Some(json!(["default", "shared"]))), &anthropic);
    assert_eq!(found(&d), [("spec.vault_key_clash", "/spec/vaults/1")]);
    assert_eq!(
        d[0].message.as_deref(),
        Some(
            "Vaults 'default' and 'shared' both hold a credential for 'GITHUB_TOKEN'; a runbook can select only one of them."
        )
    );
    // Without `default` listed the clash is gone; omitted means `default`.
    assert!(
        compile(
            &document(Some(json!(["marketing-prod", "shared"]))),
            &anthropic
        )
        .is_ok()
    );
    assert!(compile(&document(None), &anthropic).is_ok());
}

/// The vault directory runner-api built from live Anthropic vaults (Task
/// 19, recorded on both platforms): selecting a linked or owned vault
/// publishes, and once the `extra` vault is archived a runbook naming it no
/// longer does.
#[test]
fn live_vault_directory_drives_the_publish_check() {
    for platform in ["claude-api", "google-cloud"] {
        let path = format!(
            "{}/../../runner/packages/anthropic/test/fixtures/{platform}/live-vault-directory.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let recorded: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let stage = |name: &str| {
            let vaults: Vec<AnthropicVaultEntry> =
                serde_json::from_value(recorded[name].clone()).unwrap();
            context(Some(agent(Some(RunnerKind::Anthropic), Some(vaults))))
        };
        let publishes =
            |vaults: Value, name: &str| compile(&document(Some(vaults)), &stage(name)).is_ok();
        assert!(
            publishes(json!(["default", "console-run"]), "with_linked"),
            "{platform}"
        );
        assert!(
            publishes(json!(["default", "extra"]), "with_extra"),
            "{platform}"
        );
        assert!(
            publishes(json!(["default"]), "extra_archived"),
            "{platform}"
        );
        let d = errors(&document(Some(json!(["extra"]))), &stage("extra_archived"));
        assert_eq!(
            found(&d),
            [("spec.vault_unknown", "/spec/vaults/0")],
            "{platform}"
        );
        assert_eq!(
            d[0].message.as_deref(),
            Some("No Anthropic vault named 'extra' in this project (vaults: default)."),
            "{platform}"
        );
    }
}
