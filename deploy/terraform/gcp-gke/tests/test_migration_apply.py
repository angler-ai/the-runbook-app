"""Run real saved plans and provisioners against a loopback HTTPS Job fixture."""

import base64
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import secrets
import shutil
import ssl
import subprocess
import tempfile
import threading
import unittest
import zipfile

MODULE = Path(__file__).resolve().parents[1]

# Stand in for the manifest provider and the two workloads. Use the actual
# migration-checks.tf, with a fresh resource ID for every recreated Job.
FIXTURE = """
variable "endpoint" { type = string }
variable "part" { type = string }
resource "terraform_data" "job" {}
locals {
  cluster_endpoint = var.endpoint
  cluster_ca_cert = sensitive(file("cert.pem"))
  core_namespace_name = "test-core"
  runner_namespace_name = "test-runner"
  job = {
    manifest = { metadata = { name = "upgrade" }, spec = { activeDeadlineSeconds = 10 } }
    object = { spec = { selector = { matchLabels = {
      "batch.kubernetes.io/controller-uid" = terraform_data.job.id
    } } } }
  }
  core_migration_job = local.job
  runner_migration_jobs = var.part == "runner" ? [local.job] : []
}
resource "terraform_data" "rollout" {
  depends_on = [terraform_data.core_migration, terraform_data.runner_migration]
}
"""


class MigrationApplyTest(unittest.TestCase):
    def test_core(self):
        self.exercise("core", "runbook-migrate")

    def test_runner(self):
        self.exercise("runner", "migrate")

    def exercise(self, part, container):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        for name in ["migration-checks.tf", "wait-for-migration.py"]:
            shutil.copy(MODULE / name, root)
        (root / "fixture.tf").write_text(FIXTURE)
        token = secrets.token_hex(32)
        plugin = root / "gke-gcloud-auth-plugin"
        plugin.write_text(
            "#!/bin/sh\n"
            'test "$1" = --use_application_default_credentials || exit 1\n'
            "echo call >> auth-calls\n"
            f"""echo '{{"status":{{"token":"{token}"}}}}'\n"""
        )
        plugin.chmod(0o700)
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", "key.pem", "-out", "cert.pem", "-days", "1",
            "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
        ], cwd=root, capture_output=True, check=True)
        calls = []
        outcomes = ["Failed"]

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.headers.get("Authorization") != f"Bearer {token}":
                    return self.send_error(401)
                calls.append(self.path)
                target = self.path == f"/apis/batch/v1/namespaces/test-{part}/jobs/upgrade"
                outcome = outcomes.pop(0) if target and outcomes else "Complete"
                status = {"failed": 1, "conditions": [{"type": outcome, "status": "True"}]}
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"metadata": {"uid": uid}, "status": status}).encode())

        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(root / "cert.pem", root / "key.pem")
        server.socket = context.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        env = dict(os.environ, CHECKPOINT_DISABLE="1", PATH=f"{root}:{os.environ['PATH']}",
                   TF_VAR_endpoint=f"127.0.0.1:{server.server_port}", TF_VAR_part=part)
        markers = [token.encode(), base64.b64encode(token.encode()), hashlib.sha256(token.encode()).hexdigest().encode()]

        def clean(data):
            for marker in markers:
                self.assertFalse(marker in data, "fixture credential escaped")

        def terraform(*args, code=0):
            result = subprocess.run(["terraform", *args], cwd=root, env=env, timeout=30,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            clean(result.stdout)
            self.assertEqual(result.returncode, code, result.stdout.decode())
            for state in root.glob("terraform.tfstate*"):
                clean(state.read_bytes())
            return result.stdout.decode()

        def plan(code=2):
            terraform("plan", "-out=saved", "-detailed-exitcode", "-no-color", code=code)
            with zipfile.ZipFile(root / "saved") as archive:
                for name in archive.namelist():
                    clean(archive.read(name))
            return json.loads(terraform("show", "-json", "saved"))

        def create_job():
            terraform("apply", "-target=terraform_data.job", "-auto-approve")
            resources = json.loads(terraform("show", "-json"))["values"]["root_module"]["resources"]
            return next(r["values"]["id"] for r in resources if r["address"] == "terraform_data.job")

        terraform("init", "-backend=false")
        uid = create_job()
        plan()
        self.assertFalse(calls)
        error = " ".join(terraform("apply", "-no-color", "saved", code=1).split())
        self.assertIn(f"{part.title()} migration failed", error)
        self.assertIn(f"kubectl -n test-{part} logs -l job-name=upgrade -c {container}", error)
        self.assertNotIn("terraform_data.rollout", terraform("state", "list"))

        # Simulate refresh after the failed Job is deleted outside Terraform.
        terraform("state", "rm", "terraform_data.job")
        previous = uid
        uid = create_job()
        self.assertNotEqual(previous, uid)
        outcomes.extend(["Retrying", "Complete"])
        plan()
        terraform("apply", "-no-color", "saved")
        self.assertFalse(outcomes)
        self.assertIn("terraform_data.rollout", terraform("state", "list"))
        before = (len(calls), (root / "auth-calls").read_text())
        plan(code=0)
        self.assertEqual(before, (len(calls), (root / "auth-calls").read_text()))

        # Even a previously successful check must rerun for a new UID.
        terraform("state", "rm", "terraform_data.job")
        uid = create_job()
        plan()
        terraform("apply", "-no-color", "saved")
        self.assertGreater(len(calls), before[0])


if __name__ == "__main__":
    unittest.main()
