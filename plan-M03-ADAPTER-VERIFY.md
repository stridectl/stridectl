# STRIDECTL-M03 — Offline-First Adapter Verification

## Objective

Provide a reproducible, offline-first verification command for the three registered Co-CLI backends (OpenCode, Codex, Goose). The ordinary verifier must not invoke backend execution, spend provider quota, start a model request, or mutate workspace/profile files.

The adapter contract currently contains **six** required methods: `discover`, `checkAuthentication`, `prepare`, `execute`, `stream`, and `terminate`. The verifier distinguishes structural conformance from backend readiness and from optional execution lifecycle checks.

## CLI

```sh
stridectl verify [--json] [--home <path>] [--exercise]
```

- Default: structural contract, non-invasive discovery, delegated-auth metadata, profile-path validation, and error-taxonomy self-check. Does not execute a backend.
- `--home <path>`: use an isolated home directory for discovery/auth/profile path checks.
- `--exercise`: explicit opt-in to launch each installed backend CLI with a short conformance prompt, consume its event stream, and terminate/clean up the execution. The child runs with a disposable temporary working directory, which is removed afterwards. This may still incur provider quota or cost. Use fake CLI fixtures in automated tests; do not use this flag as a routine offline check.
- JSON and human-readable output report `passed`, `partial`, or `failed`. Exit codes are 0, 2, and 1 respectively.

## Verification model

Each backend report includes:

- `contractOk`: **only** whether all six required adapter methods exist.
- `checks.contract`: structural method check.
- `checks.discovery`: validates returned backend ID, installed flag, binary path/source consistency, version type, and capability list.
- `checks.authentication`: validates delegated auth and safe indicator metadata. Indicator values/credentials are never emitted.
- `checks.prepare`: requires non-empty absolute config paths confined to `$HOME/.stridectl/profiles/<workspace>`; the adapter `prepare()` operation computes paths but does not write them.
- `executionCycle`: `skipped` unless `--exercise` is explicitly supplied. An exercised run requires an event stream ending in successful `done`, and invokes `terminate()` in cleanup.
- `skippedReasons` and `violations`: make missing binaries and failed checks visible.

Overall status is calculated as follows:

| Status | Meaning | Exit |
|---|---|---:|
| `passed` | All registered backends are installed and all mandatory offline checks pass | 0 |
| `partial` | Mandatory offline checks pass, but one or more backend binaries are absent | 2 |
| `failed` | A contract, discovery, auth, path, classification, or explicitly exercised lifecycle check fails | 1 |

A missing binary is represented as backend `partial` with `backend_not_installed`; it can no longer be hidden behind `overallPass: true`.

## Test strategy

`test/verify-adapter.test.mjs` covers:

1. All-installed fake adapter fixtures pass offline verification, and prove `execute`, `stream`, and `terminate` are not called by default.
2. Missing backend produces an explicit partial result and `overallPass: false`.
3. Contract violations remain separate from auth/prepare violations; unsafe auth indicators and out-of-profile paths are excluded from output.
4. Explicit lifecycle exercise calls execute/stream/terminate using only fake adapter fixtures.
5. Built CLI `verify --home ... --exercise --json` runs fake executable fixtures, validates all backends, and does not expose environment secret values.

The automated lifecycle test uses shell fixtures and is skipped on Windows; the injected fake-adapter tests remain cross-platform. No test intentionally contacts a provider or uses a real model.

## Current implementation status

- [x] Six-method structural verifier.
- [x] Discovery result validation and missing-binary partial state.
- [x] Delegated-auth metadata validation with safe indicators only.
- [x] Profile path validation and output filtering.
- [x] Error-classification self-check.
- [x] Separate `contractOk`, backend status, and overall status.
- [x] `--home` isolated path support.
- [x] Explicit `--exercise` lifecycle gate; default is non-executing and exercised CLIs use disposable temporary working directories.
- [x] Dedicated verifier tests with fake adapters and fake CLI executables.
- [x] Historical pre-hardening baseline: `npm test` PASS 38/38 on 2026-12-01 (typecheck and build included).
- [x] Independent review completed; operator acceptance pending.

## Scope boundary

The verifier does not authenticate providers, read credential values, create profiles, run workspace tools, modify project files, or make real model requests unless the operator explicitly supplies `--exercise`. Exercised CLIs receive a disposable temporary working directory; the exercise can still consume quota/cost and backend-native behavior is not a hard security sandbox. No commit, tag, release, push, or swarm queue transition is part of this milestone implementation.

## Independent review — 2026-12-01

### Review result

**Reviewed; implementation tests pass; conditional acceptance with hardening follow-ups.** No code changes were made during this review. Operator acceptance remains pending.

### Findings and follow-up work

1. **M03-R1 — Output redaction should be source-value-aware (medium security hardening).** `SAFE_INDICATOR` accepts any uppercase identifier-shaped string, while discovery/version/path sanitization mainly detects common token formats. A malformed adapter could place an uppercase secret-like value in `auth.indicators` or another serialized field and pass the current pattern checks. Production adapters currently construct indicators from known environment-variable names and config-file labels, but the verifier should enforce that contract rather than rely on string shape. Follow-up: allowlist exact indicator names/labels and redact known non-empty environment values from every serialized field. Add uppercase and non-token secret sentinels to tests.

2. **M03-R2 — Profile confinement is lexical, not symlink-aware (medium hardening).** `verifyPrepare()` uses `relative()` over resolved path strings; it does not detect a profile directory or descendant that is a symlink to a location outside the profile root. `prepare()` currently computes paths without writing, so this does not create a write escape in the current verifier. Follow-up: reject symlink components or validate the nearest existing canonical ancestor, and add a symlink-escape fixture.

3. **M03-R3 — Exercise timeout relies on adapter compliance (low/medium robustness).** `verifyExecutionCycle()` passes `timeoutMs` to `adapter.execute()` and independently bounds stream consumption only after `execute()` returns. The current production adapter starts its child-process timeout from the request, so the tested implementation is bounded; a future adapter that ignores the request timeout could leave `--exercise` waiting indefinitely before the stream timer starts. Follow-up: define/enforce an outer execute-phase deadline or an explicit cancellation contract, and add a hanging-execute fake-adapter test.

### Verified evidence

- Target host: `sunilkr-H81`, Linux x86_64; repository commands executed as `sunilkr` after detecting the AI Commander service shell initially ran as root (`HOME=/root`).
- Node `v24.22.2`, npm `12.2.3`; `stridectl` has no `.nvmrc` and declares Node `>=20`.
- `npm run typecheck`: exit 0.
- `npm test`: exit 0; 38/38 passed on 2026-12-01 before the hardening changes, including production build and the original five M03 verifier tests.
- `git diff --check`: exit 0.
- Default verifier smoke in an isolated HOME: `partial`, `overallPass=false`, execution skipped, exit 2 when no backend CLIs are installed.
- Fake CLI `--exercise` smoke: all three fixtures completed execute/stream/terminate; no secret sentinel appeared in output. No real provider/model request was run.

### Repository / publication boundary

- `stridectl/main` HEAD `9d79e8a659fada6bcac7cc769a79d38a710e0c17`; local main equals GitHub main. Worktree remains dirty with pre-existing `package.json` and `test/stridectl.test.mjs` changes plus M03 implementation, test, and plan files. No commit, push, tag, release, or queue mutation.
- The private coordination target is `suniltnngl-gm/curl-ai-bridge` Discussion #49. This review is suitable for that private thread only; the thread explicitly prohibits public cross-posting unless separately approved.
- The public `stridectl/stridectl` Discussions area was inspected; no M03-specific discussion exists. No public post was made.

### Acceptance gate

- [x] Independent review completed.
- [x] M03-R1 exact auth indicator allowlist, source-value checks for discovery and paths, environment-value redaction, and regression tests (2026-12-02).
- [x] M03-R2 symlink-aware profile confinement and symlink-escape regression test (2026-12-02).
- [x] M03-R3 execute-phase deadline, AbortSignal cancellation, late-execution termination, and regression tests (2026-12-02).
- [x] Operator acceptance — 2026-12-02; the operator accepted M03 as implemented and authorized a five-file-only commit/push. External publication and `/SwarmTracking` synchronization remain separate.


## Hardening implementation — 2026-12-02

### Disposition

- **M03-R1 — Closed.** Replaced the shape-only uppercase indicator rule with an exact allowlist of the environment-variable names and config-file labels emitted by the three registered adapters. Collected non-empty values from secret-bearing environment variable names (API keys, keys, tokens, secrets, passwords, credentials, private/access keys, auth, cookies, sessions, database URLs, and connection strings). Redaction now traverses every report string value and key as a final serialization boundary; discovery versions and paths are filtered or redacted before inclusion. Regression coverage includes an uppercase non-token secret sentinel and an unapproved uppercase indicator.
- **M03-R2 — Closed.** `verifyPrepare()` now performs asynchronous path inspection. It canonicalizes the supplied home path through its nearest existing ancestor, checks each existing component below that home with `lstat`, rejects symlink components, and fails closed when path inspection is not possible. Only individually validated paths are emitted in the report. A symlink-escape fixture proves an in-profile lexical path cannot resolve outside the workspace profile.
- **M03-R3 — Closed.** Added optional `AbortSignal` support to `AIRequest`. The native headless adapter checks cancellation before and after discovery, binds abort to child-process termination, removes the listener at close, and waits/escalates correctly when termination has already been signalled. `verifyExecutionCycle()` now enforces its own execute-phase deadline, aborts cooperatively, and best-effort terminates an execution returned after the deadline. Tests cover cooperative cancellation, a late execution result, and termination of a real local fake-CLI child process.

### Verification — 2026-12-02

- Host: `sunilkr-H81`, Linux x86_64; Node `v24.22.2`.
- `npm run typecheck`: PASS (exit 0).
- `node --import tsx --test test/verify-adapter.test.mjs`: PASS, 10/10 M03 tests.
- `npm test`: PASS, 45/45 tests; production build included; suite duration approximately 50.0 seconds.
- `git diff --check`: PASS.
- All execution-lifecycle tests used fake adapter fixtures or a local fake CLI; no real provider/model request was issued.
- No commit, push, tag, release, discussion post, or swarm queue mutation was made. Operator acceptance remains pending.
