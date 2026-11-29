# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release on `main` (currently `0.3.x`).

## Credential & Trust-Boundary Guarantees

StrideCtl enforces strict local security boundaries:
- **Delegated native provider auth:** StrideCtl does not replace or extract native CLI credential stores. `stridectl doctor` only checks boolean presence of native environment variables or config files and never reads or prints secret values.
- **Restrictive local file permissions:** Local session records (`~/.stridectl/sessions/`) and optional BYOK keys (`~/.stridectl/keys.json`) are stored with `0700` directory and `0600` file permissions.
- **No secrets in logs or CLI output:** `--dry-run`, `doctor --json`, `keys list`, `session list|inspect`, and `telemetry --json` redact or omit secret values.
- **Execution-boundary permission gate:** `ExecutionSupervisor.run()` evaluates tool permissions before spawning child processes and fails closed on rejected tools.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues or Discussions.**

Instead, report vulnerabilities privately via GitHub Security Advisories (`Security` → `Advisories` → `Report a vulnerability` on `https://github.com/stridectl/stridectl`). Include:
- Affected version and OS/Node.js environment
- Steps to reproduce or proof of concept
- Potential impact and any suggested remediation

We will acknowledge reports within 72 hours and coordinate a fix before public disclosure.
