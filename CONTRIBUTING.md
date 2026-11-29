# Contributing to StrideCtl

Thank you for your interest in contributing to **StrideCtl** (`@stridectl/cli`)!

## Architectural Guardrails (Read First)

StrideCtl is a **Co-CLI (Companion CLI)** control plane that sits above standard native AI CLIs (`opencode`, `codex`, `goose`):

- **Do not fork or modify native AI CLIs.** Integrate backends through the `AIBackendAdapter` contract in `src/adapters/contract.ts`.
- **Preserve delegated native provider authentication.** Never impersonate an official provider application, never initiate provider sign-in during discovery, and never read/extract/log provider credential values.
- **No automatic backend daemon spawning.** Execution must only occur on explicit user invocation (`--spawn` or `adapter.execute()`).
- **Keep tests offline-safe.** All unit and integration tests must run with zero network calls and zero paid inference using isolated temporary `HOME` directories and fake local sandbox binaries.

## Development Setup

```bash
git clone https://github.com/stridectl/stridectl.git
cd stridectl
npm ci
npm run typecheck
npm test
```

## Submitting a Pull Request

1. Fork the repository and create a focused feature branch.
2. Keep changes small, well-typed, and covered by offline tests in `test/stridectl.test.mjs`.
3. Run `npm run typecheck`, `npm test`, and `npm pack --dry-run` before opening your PR.
4. Fill out `.github/PULL_REQUEST_TEMPLATE.md` and confirm all Co-CLI trust-boundary checks.

## Good First Contributions

See `ROADMAP.md` for small, clearly scoped starter tasks (adapter improvements, documentation, and offline test coverage).
