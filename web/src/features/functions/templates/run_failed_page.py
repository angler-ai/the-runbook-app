"""runbook-function:v1
inputs:
  event:
    type: object
    required: true
    properties:
      id: { type: string, required: true }
      type: { type: string, required: true }
      version: { type: integer, required: true }
      created_at: { type: datetime, required: true }
      project: { type: string, required: true }
      execution_id: { type: string, required: true }
      runbook_id: { type: string, required: true }
      status: { type: string, required: true }
      step_run_id: { type: string }
      runbook_slug: { type: string }
      runbook_title: { type: string }
      run_title: { type: string }
      run_web_url: { type: string }
      failed_step_path: { type: string }
      failed_step_title: { type: string }
      terminal_error_code: { type: string }
      terminal_error_message: { type: string }
outputs:
  action: { type: string, required: true }
  provider_ref: { type: string }
connections: ["pagerduty-events"]
"""
import json
import sys

import runbook_http


def clip(text, limit):
    return text.encode("utf-8")[:limit].decode("utf-8", errors="ignore")


def send(request):
    operation = request.get("operation")
    if not operation:
        return {"action": "skipped"}
    inputs = request["inputs"]
    event = inputs["event"]
    if event["type"] != "execution.completed" or event["status"] != "failed":
        return {"action": "skipped"}
    # Group failures by stable identifiers. Success events never close an incident.
    runbook = event["runbook_id"]
    key = f"runbook:{event['project']}:{runbook}"
    if len(key.encode()) > 255:
        raise SystemExit("Incident key exceeds 255 UTF-8 bytes")
    summary = clip(f"Runbook failed: {event.get('runbook_slug') or runbook}", 1024)
    source = "Runbook"
    severity = "warning"
    link = event.get("run_web_url")
    details = [
        {"name": "Runbook", "value": runbook},
        {"name": "Execution", "value": event["execution_id"]},
    ]
    step = event.get("failed_step_title") or event.get("failed_step_path")
    if step:
        details.append({"name": "Failed step", "value": clip(step, 512)})
    if event.get("terminal_error_code"):
        details.append({"name": "Error code", "value": clip(event["terminal_error_code"], 512)})
    if link and (not link.startswith("https://") or len(link.encode()) > 2048):
        raise SystemExit("Use an HTTPS link of at most 2048 bytes")
    params = dict(
        event_action="trigger", dedup_key=key, summary=summary,
        source=source, severity=severity, details=details,
        links=[{"href": link}] if link else [],
    )

    def confirm(response):
        body = response.json()
        if (response.status != 202 or body.get("status") != "success"
                or body.get("dedup_key") != key):
            raise runbook_http.ReceiptError("Invalid PagerDuty confirmation")
        return key

    receipt = runbook_http.keyed_write(
        operation, "pagerduty-events", "POST",
        "https://events.pagerduty.com/v2/enqueue",
        {"json": params}, provider_ref=confirm,
    )
    return {"action": "accepted", "provider_ref": receipt.provider_ref}


if __name__ == "__main__":
    print(json.dumps({"outputs": send(json.load(sys.stdin))}))
