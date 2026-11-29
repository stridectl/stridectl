# Changelog

All notable changes to `@stridectl/cli` (`stridectl` / `stride`) are documented in this file.
This project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Contributor & community foundation: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `ROADMAP.md`, `CHANGELOG.md`, `docs/RELEASING.md`, GitHub Issue forms, and PR template.
- Explicit Implementation Status column in `docs/CO_CLI_ARCHITECTURE.md`.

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
