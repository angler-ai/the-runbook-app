# Native agent sandbox lifecycle

- Before the model, the worker verifies the claim and step, starts the wall
  deadline and releases credentials to the gateway through the vault. Skills
  are pinned prompt text. Run context and checklist updates use core. Model
  requests, MCP discovery and calls, redaction and transcript writes use the
  gateway directly. A worker preflights egress policy and its release IDs
  against the authenticated gateway. A claim-scoped redaction session shares
  the lifetime of retained secrets and fails closed on gateway restart.
  Attaching a listener makes its continued presence mandatory. A decision
  has no workspace tools. Functions have their own provisioning protocol.
- Environment setup scripts must finish and record their output before the
  model. Native v2 inputs over 24 KiB use a workspace file before the first
  turn. Keyed writes need the listener's exchange journal for MCP receipts.
  Older gateways need a listener for all transcript writes. Otherwise the
  first validated workspace call starts the sandbox.
  Creation uses the current capability and counts against the step deadline.
  Each command still has its own tool timeout after provisioning.
- The controller reserves compute, checks the template and runtime, provisions
  the restricted gateway listener, runs the egress probe and installs
  authorized environment variables and credential files before returning.
  Shell network access (including curl) needs this sandbox. No credential
  material or sandbox traffic moves into the worker.
- The transcript and output evidence come from redacted model and tool data.
  The optional v2 result archive buffers up to 4 MiB of sanitized results per
  claim before the first workspace call, then writes them before the command.
  Overflow uses the existing unavailable-archive behavior (no saved path,
  context clearing disabled). The buffer dies with the claim.
- Register the deterministic ID before POST, renew only after identity
  verification, share one creation promise and never retry a failed start
  inside a claim. Shutdown and deadline signals cancel the request. DELETE
  aborts pending creation. The controller settles holds and removes listeners
  and pods on failure. Expired grants, the reaper and UID-checked orphan
  scans cover worker crashes, ambiguous creates and controller restarts.
  Claims without a sandbox still end their vault releases and release slots.
