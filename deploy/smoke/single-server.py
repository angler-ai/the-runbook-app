#!/usr/bin/env python3
"""Drive the public API against the disposable single-server installation."""
import json
import os
from http.cookiejar import CookieJar
from pathlib import Path
import sys
import time
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlparse
from urllib.request import HTTPCookieProcessor, Request, build_opener
from uuid import uuid4

ORIGIN = f"http://localhost:{os.environ.get('SMOKE_PORT', '8080')}"
RESULT = {"result": "function sandbox ready"}
FIXTURE = Path(__file__).with_name("single-server-function.yaml")

class Client:
    def __init__(self):
        self.cookies = CookieJar()
        self.opener = build_opener(HTTPCookieProcessor(self.cookies))

    def request(self, method, path, payload=None, *, status=200, headers=None):
        request = Request(ORIGIN + path, method=method)
        request.add_header("Origin", ORIGIN)
        request.add_header("X-Runbook-CSRF", "1")
        request.add_header("Idempotency-Key", uuid4().hex)
        for key, value in (headers or {}).items():
            request.add_header(key, value)
        if payload is not None:
            request.add_header("Content-Type", "application/json")
            request.data = json.dumps(payload).encode()
        try:
            response = self.opener.open(request, timeout=10)
        except HTTPError as error:
            response = error
        with response:
            if response.code != status:
                # API bodies may contain credentials or session state.
                raise RuntimeError(f"{method} {path} returned {response.code}, expected {status}")
            return json.loads(response.read()), response.headers

    def login(self, file, expected=200):
        url = next(line for line in file.read_text().splitlines()
                   if line.startswith(ORIGIN + "/sign-in/cli#token="))
        token = parse_qs(urlparse(url).fragment)["token"][0]
        self.request("POST", "/api/auth/sign-in/cli", {"token": token}, status=expected)

    def assert_result(self, execution):
        run, _ = self.request("GET", f"/v1/executions/{execution}")
        assert run["steps"][0]["status"] == "succeeded", "the function step did not succeed"
        assert run["steps"][0]["outputs"] == RESULT, "the function produced an unexpected result"

def run(client, project, runbook, deadline):
    execution, _ = client.request("POST", f"/v1/projects/{project}/executions", {
        "runbook": runbook, "version": 1, "inputs": {}, "fields": {}, "tags": [],
    }, status=201)
    execution_id = execution["id"]
    while time.monotonic() < deadline:
        current, _ = client.request("GET", f"/v1/executions/{execution_id}")
        steps = current["steps"]
        if steps and steps[0]["status"] == "succeeded":
            client.assert_result(execution_id)
            return execution_id
        if steps and steps[0]["status"] in ("failed", "exhausted", "blocked"):
            raise RuntimeError("The native function failed to run")
        time.sleep(1)
    raise RuntimeError("The native function missed its two-minute deadline")

def create(client, path, started):
    me, _ = client.request("GET", "/v1/me")
    assert me["org"]["role"] == "owner", "the installed owner could not sign in"
    org = me["org"]["id"]
    projects, _ = client.request("GET", f"/v1/orgs/{org}/projects")
    project = next(item["id"] for item in projects["items"] if item["slug"] == "default")
    registry, _ = client.request("GET", f"/v1/orgs/{org}/runner")
    assert {runner["kind"] for runner in registry["runners"] if runner["status"] == "ready"} == {
        "native", "anthropic"
    }, "both runners must be online"
    group = next(item["id"] for item in registry["groups"] if item["kind"] == "native")
    policy_path = f"/v1/projects/{project}/function-policy"
    _, policy = client.request("GET", policy_path)
    client.request("PUT", policy_path, {"enabled": True, "editors_can_publish": False, "group_id": group},
                   headers={"If-Match": policy["ETag"]})
    created, _ = client.request("POST", f"/v1/projects/{project}/runbooks",
                                {"source": FIXTURE.read_text()}, status=201)
    runbook = created["runbook_id"]
    prefix = f"/v1/runbooks/{runbook}"
    _, draft = client.request("GET", prefix + "/draft")
    review, _ = client.request("POST", prefix + "/publish-review", {}, headers={"If-Match": draft["ETag"]})
    assert not review["blockers"], "review blocked the sandbox fixture"
    client.request("POST", prefix + "/publish-review/confirm", {"review_token": review["review_token"]},
                   status=201, headers={"If-Match": draft["ETag"]})
    execution = run(client, project, runbook, started + 120)
    path.write_text(json.dumps({
        "project": project, "runbook": runbook, "execution": execution,
        "function_seconds": round(time.monotonic() - started, 2),
    }))

def check_logs(path, private_dir):
    log = path.read_bytes()
    secret_keys = ("PASSWORD", "SECRET", "TOKEN")
    for env in (private_dir / "data" / "secrets").glob("*.env"):
        for line in env.read_text().splitlines():
            key, separator, value = line.partition("=")
            if separator and any(word in key for word in secret_keys) and len(value) >= 32:
                if value.encode() in log:
                    raise RuntimeError("Container logs contain a staged credential")
    for link in private_dir.glob("*.link"):
        for line in link.read_text().splitlines():
            if "#token=" in line and line.split("#token=", 1)[1].encode() in log:
                raise RuntimeError("Container logs contain a sign-in link")
    for cookie in (private_dir / "browser-sessions").read_bytes().splitlines():
        if cookie and cookie in log:
            raise RuntimeError("Container logs contain a browser session")

def main():
    mode, work = sys.argv[1:]
    private = Path(work)
    state_path = private / "state.json"
    client = Client()
    started = time.monotonic()
    if mode == "initial":
        rejected, _ = client.request("POST", "/api/auth/sign-in/cli", {}, status=401)
        assert rejected["code"] == "auth.cli_link_invalid"
        client.login(private / "initial.link")
        create(client, state_path, started)
    else:
        state = json.loads(state_path.read_text())
        if mode == "updated":
            client.login(private / "rewound.link")
            client.assert_result(state["execution"])
            state["after_update"] = run(client, state["project"], state["runbook"], started + 120)
            state_path.write_text(json.dumps(state))
        elif mode in ("restored", "rerun"):
            if mode == "restored":
                client.login(private / "rewound.link", expected=401)
            client.login(private / (mode + ".link"))
            client.assert_result(state["execution"])
            client.request("GET", f'/v1/executions/{state["after_update"]}', status=404)
            if mode == "rerun":
                run(client, state["project"], state["runbook"], started + 120)
        elif mode == "logs":
            check_logs(private / "containers.log", private)
        else:
            raise ValueError("Invalid smoke mode")
    if mode != "logs":
        for cookie in client.cookies:
            if "session_token" in cookie.name:
                with (private / "browser-sessions").open("a") as file:
                    file.write(cookie.value + "\n")

if __name__ == "__main__":
    main()
