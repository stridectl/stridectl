# StrideCtl Co-CLI Architecture & Compatibility Matrix

## 1. Architectural Principle

StrideCtl is a **Co-CLI (Companion CLI)** control plane that sits above standard native AI CLIs (`opencode`, `codex`, `goose`).

- **StrideCtl owns:** unified CLI/TUI, workspace profile compilation (`sync`), session lifecycle persistence (`~/.stridectl/sessions/`, `0600`), execution supervision (`ExecutionSupervisor`), permission governance (`always` / `reject` / `once`), normalized error taxonomy, and aggregated telemetry (`stridectl telemetry`).
- **Native AI CLIs own:** provider authentication, native credential stores, and model execution.
- **Trust boundary:** StrideCtl never impersonates a provider application, never initiates provider sign-in during discovery, never extracts/exposes native provider credentials, and never auto-spawns backend daemons.

## 2. Backend Compatibility Matrix

| Backend | Binary Resolution | Headless Capabilities | Delegated Auth Signals (Non-Invasive) | Execution Args |
|---|---|---|---|---|
| **OpenCode** | `~/.stridectl/bin/opencode` → `PATH` | `structured_sdk`, `headless_cli`, `json_stream` | Native env vars, `~/.local/share/opencode/auth.json`, `~/.config/opencode/opencode.json` | `opencode run --format json [--model M] <prompt>` |
| **Codex** | `~/.stridectl/bin/codex` → `PATH` | `headless_cli`, `json_stream` | `OPENAI_API_KEY`, `CODEX_API_KEY`, `~/.codex/auth.json`, `~/.codex/config.toml` | `codex exec --json [--model M] <prompt>` |
| **Goose** | `~/.stridectl/bin/goose` → `PATH` | `headless_cli` | Native env vars, `GOOSE_PROVIDER`, `~/.config/goose/config.yaml` | `goose run --text <prompt>` |

## 3. Security & Reliability Invariants

- **Atomic Session Writes:** Temp-file + `rename` with `0700` directory and `0600` file permissions.
- **Execution-Boundary Permission Gate:** `ExecutionSupervisor.run()` evaluates `permissionGate` (`evaluatePermissionPolicy`) before spawning any child process; rejected tools fail closed with `permission_denied:<tool>`.
- **Concurrency & Timeouts:** `maxConcurrent` admission control (`concurrency_limit_exceeded`) + bounded `timeoutMs` cancellation (`SIGTERM` → `SIGKILL`) + `shutdownAll()`.
- **Orphan Recovery:** `stridectl session recover` reconciles `running` sessions with dead PIDs into `interrupted`.
