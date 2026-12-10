use std::process::Command;

#[test]
fn published_lifecycle_commands_keep_the_v1_contract() {
    let cli = env!("CARGO_BIN_EXE_runbook");
    let probe = Command::new(cli)
        .args(["server", "__interfaces", "--json"])
        .output()
        .unwrap();
    assert!(probe.status.success(), "{:?}", probe.stderr);
    let interfaces: serde_json::Value = serde_json::from_slice(&probe.stdout).unwrap();
    for key in ["update", "bundle"] {
        assert!(interfaces[key].as_array().unwrap().contains(&1.into()));
    }

    let update = Command::new(cli)
        .args([
            "server",
            "__update-v1",
            "--data-dir",
            "/unused",
            "--to",
            "0.3.2",
            "--backup",
            "fixture",
            "--help",
        ])
        .output()
        .unwrap();
    assert!(update.status.success(), "{:?}", update.stderr);
    let help = String::from_utf8(update.stdout).unwrap();
    for flag in ["--data-dir", "--to", "--backup"] {
        assert!(help.contains(flag));
    }
}

#[test]
fn server_up_rejects_privileged_ports_and_domain_with_port() {
    let cli = env!("CARGO_BIN_EXE_runbook");
    for (args, expected) in [
        (&["--port", "1023"][..], "1024"),
        (&["--port", "65536"][..], "65536"),
        (
            &["--port", "18080", "--domain", "runbook.example.test"][..],
            "cannot be used with",
        ),
    ] {
        let result = Command::new(cli)
            .args(["server", "up"])
            .args(args)
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(2));
        assert!(String::from_utf8_lossy(&result.stderr).contains(expected));
    }
}
