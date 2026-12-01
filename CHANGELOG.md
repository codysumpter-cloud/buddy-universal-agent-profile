# Changelog

All notable BUAP changes should be documented here.

## 2026-12-01 — Connected execution and recoverable missions

### Added

- Permissioned MCP tool discovery and invocation in the ACP agent using the
  official TypeScript SDK, with stdio and Streamable HTTP transports.
- An optional authenticated A2A bridge using the official JavaScript SDK,
  receiving-host policy checks, evidence-gated results and bounded duplicate
  request suppression.
- Optional atomic mission file storage with revision checks, paired-state
  validation and explicit capability re-probing after recovery.
- A connected smoke test through A2A, ACP, the bundled GitHub MCP server and
  durable mission recovery, including an opt-in public GitHub read.

### Fixed

- Queued mission work remains discoverable after an agent is paused and resumed.
- Restored missions require matching reservations and completion evidence in both
  directions.
- Failed work keeps unknown usage pending instead of silently refunding its
  reservation; measured usage can be reconciled with evidence.
- The portable ACP agent installs on Linux without `--force`; its Apple helper
  remains protected by macOS execution guards.

The core policy packages remain dependency-free. Protocol SDKs are isolated in
the optional runtime adapters; no external runtime is installed or enabled by
loading BUAP instructions.

## Unreleased - v1.1 full upgrades

### Added

- Capability negotiation standard.
- Capability declaration JSON schema.
- Multi-agent arbitration standard.
- Capability negotiation conformance case.
- Multi-agent arbitration conformance case.
- No-dependency BUAP conformance checker script.
- GitHub Actions BUAP conformance workflow.

### Changed

- README now documents Kernel, capability negotiation, arbitration, schemas, scripts, workflow, and canonical routing.
- Cross-reference matrix now maps Kernel, new standards, schemas, automation, and new conformance cases.
- Conformance README now documents manual prompt/rubric tests and automated repo docs/spec checks.
- v1.1 roadmap now separates implemented upgrades from remaining polish.

## v1.0.0 - 2026-06-15

### Added

- Runtime contract standard.
- Failure modes standard.
- Memory discipline standard.
- Multi-agent negotiation standard.
- Universal agent fingerprint standard.
- Prismtek ecosystem map.
- Local-first runtime integration guide.
- Orchestration-loop conformance expectation.
- ChatGPT Project external overlays knowledge file.
- BUAP Kernel micro-profile.
- Ponytail instruction overlay guidance.
- Caveman instruction overlay guidance.
- Symphony agent pack overlay guidance.
- Universal AI chat/search overlay guidance.
- Adapter overlay guidance for supported adapter templates.

### Changed

- Strengthened Buddy profile.
- Strengthened Lil' Buddy profile.
- Updated BUAP Lite, Standard, Full, and paste-anywhere prompt tiers.
- Updated AGENTS, CLAUDE, CODEX, and adapter docs to clarify overlay priority.
- Clarified re-brief behavior in the Buddy/Lil' Buddy loop.
- Clarified runtime capability detection and claim labels.

### Fixed

- Improved repo and runtime routing clarity.
- Improved blocked-mode and partial-completion documentation.
- Tightened verification wording to reduce fake success claims.
- Made low-context fallback behavior more explicit.
