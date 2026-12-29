Edit spec.triggers through the runbook draft workflow. Schedules require five cron fields, timezone and literal inputs covering required values. For an existing schedule use list_schedules() then change_schedule() with action pause or resume and the exact project, runbook and trigger IDs.
```yaml
metadata: {id: daily-review}
spec:
  inputs:
    service: {type: string, required: true}
  triggers:
    schedule:
      - id: daily
        cron: "0 9 * * 1-5"
        timezone: America/Los_Angeles
        inputs: {service: api}
    webhook:
      - id: deployed
        payload:
          service: {type: string, required: true}
          event_id: {type: string, required: true}
        inputs: {service: "${{ payload.service }}"}
        dedupe: "${{ payload.event_id }}"
  steps:
    - id: check
      actor: human
      instructions: "Check ${{ inputs.service }}"
```
An inbound webhook trigger starts a run. Declare payload fields before using them. Use a stable delivery ID for deduplication. Outbound event subscriptions deliver notifications separately. Leave signing secrets and delivery setup on the project page. See doc:reference/keys.
