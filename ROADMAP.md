# StrideCtl Roadmap

## Completed

### `v0.1.0` — Initial Multi-Runtime Wrapper
- Isolated workspace profile compilation (`stridectl sync`) for OpenCode, Codex, and Goose.
- Explicit multi-engine spawner (`--spawn`, `--engine`, `--dry-run`) with zero auto-spawning.
- Local `0600` BYOK key store (`stridectl keys set|list|rm`).
- Interactive Ink session view (`SessionView.tsx`) via `@opencode-ai/sdk`.

### `v0.2.0` — Interactive Controls & Telemetry
- Interactive tool-approval prompts (`permission.updated` / `permission.replied`) in `SessionView.tsx`.
- Per-turn and cumulative session token/cost telemetry helpers and status bar.

### `v0.3.0` — Co-CLI Architecture (Stages 1–7)
- Unified `AIBackendAdapter` contract (`src/adapters/contract.ts`) and non-invasive `stridectl doctor` discovery & delegated auth detection (`src/adapters/backends.ts`).
- Unified headless execution (`prepare`, `execute`), JSONL streaming normalization (`stream`), and bounded cancellation (`terminate`).
- Normalized error taxonomy (`src/adapters/errors.ts`), bounded `timeoutMs`, and orphan session recovery (`stridectl session recover`).
- Production `ExecutionSupervisor` (`src/runtime/supervisor.ts`) with concurrency limits, execution-boundary permission gate (`permission_denied:<tool>`), and `getHealth()` metrics.
- Atomic `0600` session persistence (`src/runtime/sessions.ts`) and unified `stridectl session list|inspect` + `stridectl telemetry` CLI commands.
- Co-CLI architecture & compatibility matrix (`docs/CO_CLI_ARCHITECTURE.md`) and clean consumer installation verification.

### `STRIDECTL-MILESTONE-02` — Contributor & Community Foundation
- Contributor guide (`CONTRIBUTING.md`), Code of Conduct (`CODE_OF_CONDUCT.md`), and Security Policy (`SECURITY.md`).
- Standardized GitHub Issue forms and PR template.
- Public roadmap, changelog, and release runbook.

### Cross-Platform CI Matrix
- GitHub Actions verification across Ubuntu, macOS, and Windows with Node.js 20 and 22 (six CI lanes).
- Each lane runs `npm ci`, typecheck, the offline test suite, and `npm pack --dry-run`.

### `STRIDECTL-SESSION-PRUNE-001` — Safe Session Archival
- `stridectl session prune` archives only completed sessions older than a configurable retention period; dry-run is the default and `--apply` is explicit.
- Recovery of interrupted archive writes, collision and symlink safeguards, restrictive permissions, and idempotent re-runs.
- Covered by offline regression tests in `test/stridectl.test.mjs`.

## Planned

- **Additional Backend Adapters:** Community-proposed native AI CLI adapters (e.g., Aider, Claude Code, Gemini CLI) implementing `AIBackendAdapter` without forking native tools.
- **Live TUI Supervision View:** Connect `ExecutionSupervisor` streaming events and permission prompts directly into `SessionView.tsx` for non-OpenCode backends.
- **Workspace Management Commands:** `stridectl workspace create|list` wrappers around canonical `workspace.yaml` profiles.

## Good First Contributions

1. **Add JSONL parser edge-case tests** in `test/stridectl.test.mjs` for partial/multi-byte UTF-8 chunks in `normalizeBackendLine()`.
2. **Improve `stridectl doctor` human-readable output** with clearer hints when a backend binary is missing vs. installed-but-unconfigured.
3. **Propose a new backend adapter** using the Backend Integration Proposal issue form.
