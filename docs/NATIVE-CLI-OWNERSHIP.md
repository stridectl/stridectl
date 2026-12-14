# Native CLI Ownership Guard

Status: **Active invariant** for the StrideCtl Co-CLI architecture.

## Rule

OpenCode is a user-owned native backend, not a StrideCtl-managed dependency. StrideCtl may discover, validate, supervise, and invoke the executable using supported native interfaces. It must not install, clone, fork, replace, relocate, wrap, or place a private OpenCode copy ahead of the user's installation.

## Executable resolution

1. An explicitly configured `OPENCODE_BIN` override is authoritative and fails closed if invalid.
2. Otherwise resolve `opencode` from the user-provided `PATH`.
3. If not found on `PATH`, check the conventional `~/.opencode/bin/opencode` location.
4. Never probe `~/.stridectl/bin/opencode` or `~/.stridectl/tools/npm/opencode`. Never prepend `~/.stridectl/bin` to the OpenCode child process `PATH`.

## Ownership boundaries

- OpenCode owns its executable, provider authentication, native sessions, database, cache, and user configuration.
- StrideCtl owns orchestration, adapter contracts, supervision, permissions, and its own session/profile metadata.
- StrideCtl installation and cleanup must not delete or migrate OpenCode user data.
- `stridectl install opencode` is intentionally unsupported. Install or update OpenCode independently using its official distribution path.
- A future request to install, migrate, or change a native CLI requires explicit authorization for that specific action; Co-CLI development does not imply such authorization.

## Regression gates

- Resolver tests prove user `PATH` wins even when a private StrideCtl binary exists.
- Spawner tests prove the OpenCode child `PATH` is not prefixed with `~/.stridectl/bin`.
- Installer tests prove OpenCode private installation is rejected.
- Documentation and code must not reintroduce private OpenCode resolution or installation.
