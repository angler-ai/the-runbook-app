// The API enables this bundle. Other core consumers, such as the runner's
// redaction module, can still build without Node or the docs sources.
fn main() {
    if std::env::var_os("CARGO_FEATURE_DOCS").is_none() {
        return;
    }
    const SCRIPT: &str = "../../site/scripts/agent-docs.mjs";
    println!("cargo:rerun-if-changed={SCRIPT}");
    println!("cargo:rerun-if-changed=../../site/src/content/docs");
    let output =
        std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("docs.deflate");
    let status = std::process::Command::new("node")
        .arg(SCRIPT)
        .arg(output)
        .status()
        .expect("Node.js is required to bundle the Runbook documentation");
    assert!(
        status.success(),
        "unable to generate the documentation bundle"
    );
}
