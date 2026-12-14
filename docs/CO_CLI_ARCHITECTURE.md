# StrideCtl Co-CLI Architecture & Compatibility Matrix

## 1. Architectural Principle

StrideCtl is a **Co-CLI (Companion CLI)** control plane that sits above standard native AI CLIs (`opencode`, `codex`, `goose`).

- **StrideCtl owns:** unified CLI/TUI, workspace profile compilation (`sync`), session lifecycle persistence (`~/.stridectl/sessions/`, `0600`), execution supervision (`ExecutionSupervisor`), permission governance (`always` / `reject` / `once`), normalized error taxonomy, and aggregated telemetry (`stridectl telemetry`).
- **Native AI CLIs own:** provider authentication, native credential stores, and model execution.
- **Trust boundary:** StrideCtl never impersonates a provider application, never initiates provider sign-in during discovery, never extracts/exposes native provider credentials, and never auto-spawns backend daemons.

## 2. Backend Compatibility Matrix

| Backend | Integration | Auth / Execution | Binary Resolution | Headless Capabilities | Implementation Status (Repo Evidence) |
|---|---|---|---|---|---|
| **OpenCode** | Adapter (`backends.ts`) | Native / Native | `OPENCODE_BIN` → user `PATH` → `~/.opencode/bin/opencode` fallback | `structured_sdk`, `headless_cli`, `json_stream` | **Implemented & verified offline** (`discover`, `checkAuthentication`, `prepare`, `execute`, `stream`, `terminate`, `SessionView` SDK attach; 7/7 offline tests PASS) |
| **Codex** | Adapter (`backends.ts`) | Native / Native | `~/.stridectl/bin/codex` → `PATH` | `headless_cli`, `json_stream` | **Implemented & verified offline** (`discover`, `checkAuthentication`, `prepare`, `execute`, `stream`, `terminate`, profile sync; 7/7 offline tests PASS) |
| **Goose** | Adapter (`backends.ts`) | Native / Native | `~/.stridectl/bin/goose` → `PATH` | `headless_cli` | **Implemented & verified offline** (`discover`, `checkAuthentication`, `prepare`, `execute`, `stream`, `terminate`, profile sync; 7/7 offline tests PASS) |

*Note: Verification above reflects offline unit/integration tests with isolated test fixtures and consumer-install discovery checks. Live provider API execution depends on the user's native CLI authentication and is intentionally excluded from automated CI.*

## 3. Native CLI Ownership

OpenCode is an independently installed, user-owned backend. StrideCtl may discover, validate, supervise, and invoke the native executable through its supported interface; it must not install, clone, fork, replace, relocate, wrap, or prioritize a private managed copy. Default discovery checks an explicit `OPENCODE_BIN`, then the user's `PATH`, then the standard `~/.opencode/bin/opencode` fallback. StrideCtl must not prepend `~/.stridectl/bin` to OpenCode's child `PATH`.

The native OpenCode installation, authentication, session database, cache, and user configuration remain outside StrideCtl installation and cleanup operations. Any future install/migration work requires a separate, explicit user authorization and must preserve those data stores.

See [Native CLI Ownership Guard](NATIVE-CLI-OWNERSHIP.md) for the enforceable policy and regression gates.

## 4. Security & Reliability Invariants

- **Atomic Session Writes:** Temp-file + `rename` with `0700` directory and `0600` file permissions.
- **Execution-Boundary Permission Gate:** `ExecutionSupervisor.run()` evaluates `permissionGate` (`evaluatePermissionPolicy`) before spawning any child process; rejected tools fail closed with `permission_denied:<tool>`.
- **Concurrency & Timeouts:** `maxConcurrent` admission control (`concurrency_limit_exceeded`) + bounded `timeoutMs` cancellation (`SIGTERM` → `SIGKILL`) + `shutdownAll()`.
- **Orphan Recovery:** `stridectl session recover` reconciles `running` sessions with dead PIDs into `interrupted`.
