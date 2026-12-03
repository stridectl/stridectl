# Changelog

All notable changes to `@stridectl/cli` (`stridectl` / `stride`) are documented in this file.
This project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.1] - 2026-12-03

### Added
- MIT `LICENSE` file and `license` field in `package.json`.
- Tag-triggered release workflow (`.github/workflows/release.yml`) that verifies tag, `package.json`, `src/index.tsx`, and changelog alignment, creates the GitHub Release, and publishes to npm with provenance behind a manually approved `npm-publish` environment.

### Improved
- Package metadata: `repository`, `homepage`, `bugs`, and `publishConfig.access`, so the npm page links back to GitHub.
- Release runbook documents the automated workflow and its one-time setup.

## [0.4.0] - 2026-12-02

### Added
- Project-isolated session context management with reconstruction and archival, plus a cross-platform conversation store with atomic writes and SHA-256 integrity checks.
- Resource-gated quota scheduling, evidence-aware quota rotation, and a durable quota journal.
- Offline adapter verification controls and the `stridectl verify` command for the M03 adapter workflow.
- Deterministic offline session summarization, layered content-hash prompt caching, and AES-256-GCM encrypted compaction envelopes.
- Fail-closed session automation, progressive-evolution evaluation, and ThinkingPrefs resolution.
- Session pruning with atomic archival and safety checks.

### Improved
- Session persistence and recovery, Windows path handling, concurrent session writes, and cross-platform CI coverage across Linux, macOS, and Windows on Node 20 and Node 22.
- Contributor, security, roadmap, architecture, and release-management documentation.

### Fixed
- Windows quota test path expectations and ESM preload URL handling for paths containing spaces or special characters.

## [0.3.0] - 2026-11-29

### Added
- Unified `AIBackendAdapter` contract (`src/adapters/contract.ts`) and non-invasive discovery + delegated native auth detection for OpenCode, Codex, and Goose (`src/adapters/backends.ts`).
- Unified headless execution (`prepare`, `execute`), JSONL streaming normalization (`stream`, `normalizeBackendLine`), and bounded cancellation (`terminate`).
- Normalized error taxonomy (`src/adapters/errors.ts`) and bounded execution timeouts (`timeoutMs`).
- Production `ExecutionSupervisor` (`src/runtime/supervisor.ts`) with concurrency limits, execution-boundary permission gate (`permission_denied:<tool>`), `shutdownAll()`, and `getHealth()` metrics.
- Atomic `0600` local session persistence (`src/runtime/sessions.ts`), orphan recovery (`stridectl session recover`), `stridectl session list|inspect`, and `stridectl telemetry` CLI commands.
- Co-CLI architecture & compatibility matrix (`docs/CO_CLI_ARCHITECTURE.md`) and offline/consumer-install verification (7/7 tests).

## [0.2.0] - 2026-11-29

### Added
- Interactive tool-approval prompts (`permission.updated` / `permission.replied`) in `SessionView.tsx`.
- Per-turn and cumulative session token/cost telemetry helpers, status bar rendering, and offline unit tests.

## [0.1.0] - 2026-11-29

### Added
- Initial `@stridectl/cli` release: isolated workspace profile compiler (`sync`), multi-engine spawner (`opencode`, `codex`, `goose`), local `0600` BYOK key store (`keys`), interactive `SessionView`, offline test suite, and GitHub Actions CI.
