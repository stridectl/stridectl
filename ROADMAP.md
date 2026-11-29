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

## In Progress

### `STRIDECTL-MILESTONE-02` — Contributor & Community Foundation
- Contributor guide (`CONTRIBUTING.md`), Code of Conduct (`CODE_OF_CONDUCT.md`), Security Policy (`SECURITY.md`).
- Standardized GitHub Issue forms and PR template.
- Public roadmap, backend compatibility status matrix, changelog, and release runbook.

## Planned

- **Cross-Platform CI Matrix:** Expand automated test coverage to macOS and Windows runners alongside Linux.
- **Additional Backend Adapters:** Community-proposed native AI CLI adapters (e.g., Aider, Claude Code, Gemini CLI) implementing `AIBackendAdapter` without forking native tools.
- **Live TUI Supervision View:** Connect `ExecutionSupervisor` streaming events and permission prompts directly into `SessionView.tsx` for non-OpenCode backends.
- **Workspace Management Commands:** `stridectl workspace create|list` wrappers around canonical `workspace.yaml` profiles.

## Good First Contributions

1. **Add JSONL parser edge-case tests** in `test/stridectl.test.mjs` for partial/multi-byte UTF-8 chunks in `normalizeBackendLine()`.
2. **Improve `stridectl doctor` human-readable output** with clearer hints when a backend binary is missing vs. installed-but-unconfigured.
3. **Add `stridectl session prune`** to archive or remove old completed session files under `~/.stridectl/sessions/`.
4. **Propose a new backend adapter** using the Backend Integration Proposal issue form.
