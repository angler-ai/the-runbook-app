"""runbook-function:v1
inputs:
  key: { type: string, required: true }
outputs:
  action: { type: string, required: true }
  provider_ref: { type: string }
connections: [pagerduty-events]
"""
import json
import sys

import runbook_http


def send(request):
    operation = request.get("operation")
    if not operation:
        return {"action": "skipped"}
    inputs = request["inputs"]
    key = inputs["key"]
    if not key.strip() or len(key.encode("utf-8")) > 255 or any(ord(c) < 32 for c in key):
        raise SystemExit("Use an incident key of 1 to 255 UTF-8 bytes")
    # The reviewed policy removes trigger-only fields on resolve.
    params = dict(event_action="resolve", dedup_key=key, summary="", source="",
                  severity="info", details=[], links=[])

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
