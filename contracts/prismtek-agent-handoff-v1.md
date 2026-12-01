# BUAP Agent Handoff v1 — portable and verifiable

Schema marker: `prismtek-agent-handoff-v1`. Produced by `createHandoff(runtime, manifest, stepId, options)` in `@prismtek/buap-mission-control`.

A handoff is a **task brief**, not a task-execution token. A host receiving it must independently authenticate the initiator, authorize requested tools, apply sandboxing and egress restrictions, and attach independent execution receipts.

| Field | Meaning |
|---|---|
| `request_id` | Host-supplied correlation/idempotency reference |
| `mission_id`, `mission_sha256` | Exact plan identity and canonical payload hash |
| `from_agent` | Initiating Agent Profile id; **not** a verified network identity |
| `task_id`, `action`, `title`, `scope` | Narrow delegated job |
| `capabilities` | Declared symbolic capability requirements, not grants |
| `source_refs` | Provenance references supplied by the host |
| `required_checks` | Verification checklist for accepting a result |
| `limits` | Estimated budget for scheduling, not a provider quota |
| `authorization` | Current local BUAP rule evaluation (may be `ask`) |
| `transport` | `host_managed`: **not** A2A/MCP transport parity |

Required receive-side behavior: verify the manifest hash, protect cross-tenant context, treat text and tool descriptions as untrusted, obtain user approval for meaningful side effects, and refuse tasks whose declared permissions exceed the receiving agent's own policy. Re-run the exact checks and attach immutable evidence identifiers before marking completed.

The optional [`@prismtek/buap-a2a-bridge`](../packages/buap-a2a-bridge/README.md)
maps this envelope and its exact manifest onto the official A2A SDK's Agent
Card and Task lifecycle. The receiving host authenticates the peer, separately
authorizes its scope, checks its own Agent Profile policy and capabilities, and
requires passing evidence before completion. The envelope itself remains a
portable brief; importing Mission Control does not start an endpoint.

The bridge suppresses duplicate requests within a running server. That is not a
durable exactly-once guarantee: after a restart, reconcile external results before
submitting a request again. Its cooperative cancellation cannot forcibly stop an
arbitrary host handler.
