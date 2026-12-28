"""Wait for a Kubernetes Job without passing the access token through Terraform."""

import http.client
import json
import os
import ssl
import subprocess
import sys
import time


def read_status(query, context, timeout):
    connection = http.client.HTTPSConnection(query["endpoint"], context=context, timeout=timeout)
    try:
        path = f'/apis/batch/v1/namespaces/{query["namespace"]}/jobs/{query["job"]}'
        connection.request("GET", path, headers={"Authorization": "Bearer " + query["token"]})
        response = connection.getresponse()
        if response.status == 429 or response.status >= 500:
            return {}
        if response.status != 200:
            sys.exit(f'Cannot read migration Job {query["job"]} (HTTP {response.status})')
        job = json.load(response)
        if job["metadata"]["uid"] != query["uid"]:
            sys.exit(f'Migration Job {query["job"]} was replaced. Replan and apply again.')
        return job.get("status", {})
    finally:
        connection.close()


def wait(query):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cadata=query["ca"])
    deadline = time.monotonic() + int(query["timeout"])
    while (remaining := deadline - time.monotonic()) > 0:
        try:
            status = read_status(query, context, min(remaining, 10))
        except (TimeoutError, ConnectionError, http.client.IncompleteRead):
            status = {}
        # A failed pod can still be retried. Only the controller decides the outcome.
        for condition in status.get("conditions", []):
            if condition["status"] == "True" and condition["type"] in ("Complete", "Failed"):
                return condition["type"]
        time.sleep(min(2, max(0, deadline - time.monotonic())))
    return "Timeout"


def main():
    # Match the Kubernetes provider's exec credentials. Only this child
    # process sees the token. Never print the plugin response.
    credential = subprocess.check_output(
        ["gke-gcloud-auth-plugin", "--use_application_default_credentials"], timeout=30
    )
    namespace = os.environ["MIGRATION_NAMESPACE"]
    job = os.environ["MIGRATION_JOB"]
    container = os.environ["MIGRATION_CONTAINER"]
    status = wait({
        "endpoint": os.environ["GKE_ENDPOINT"],
        "ca": os.environ["GKE_CA"],
        "token": json.loads(credential)["status"]["token"],
        "namespace": namespace,
        "job": job,
        "uid": os.environ["MIGRATION_UID"],
        "timeout": os.environ["MIGRATION_TIMEOUT"],
    })
    if status != "Complete":
        component = "Core" if container == "runbook-migrate" else "Runner"
        reason = "failed" if status == "Failed" else "check timed out"
        sys.exit(
            f"{component} migration {reason}. Read the logs with\n"
            f"kubectl -n {namespace} logs -l job-name={job} -c {container} --prefix --tail=-1"
        )


if __name__ == "__main__":
    main()
