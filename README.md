# @stridectl/cli (`stridectl` / `stride`)

Multi-runtime AI CLI wrapper & open-core team control plane for **OpenCode**, **Codex**, and **Goose**.

## Features

- **Zero Auto-Spawn Safety:** Never starts background daemons or servers unless `--spawn` is explicitly passed and confirmed (or `--yes`).
- **Multi-Engine Profile Compiler (`sync`):** Compiles a single `workspace.yaml` (or remote `--org <slug>` policy) into isolated `opencode.json`, `codex/config.toml`, and `goose/config.yaml` profiles under `~/.stridectl/profiles/<name>`.
- **Multi-Engine Spawner (`run --spawn --engine`):** Launches `opencode`, `codex`, or `goose` with isolated config directories (`OPENCODE_CONFIG_DIR`, `CODEX_HOME`, `GOOSE_CONFIG_DIR`), preferring sandboxed binaries in `~/.stridectl/bin/`.
- **Local BYOK Key Store (`keys`):** Stores provider API keys (`openai`, `anthropic`, `gemini`, `openrouter`, `groq`) in `~/.stridectl/keys.json` with `0600` permissions, masked output, and automatic child-process env injection.
- **Interactive Session TUI (`run --url`):** Connects to an attached OpenCode server via `@opencode-ai/sdk` with streaming Ink chat output.
- **Offline Discovery & Sandboxed Installs (`doctor`, `install`):** Inspects OS, runtime managers, and AI CLIs offline; installs tools into `~/.stridectl/bin/`.

## Quick Start

```bash
# Install dependencies & build
npm ci
npm run build

# Link locally as `stridectl` and `stride`
npm link

# Check environment offline
stridectl doctor

# Compile workspace.yaml into isolated OpenCode, Codex, and Goose profiles
stridectl sync -f workspace.yaml

# Store a BYOK API key (0600 permissions)
stridectl keys set openai
stridectl keys list

# Preview an isolated multi-engine launch without starting any process
stridectl run --spawn --engine codex --profile default --dry-run

# Attach interactive Ink TUI to an existing OpenCode server
stridectl run --url http://127.0.0.1:4096
```

## Development & Verification

```bash
npm run typecheck
npm test
```

## npm Publish Checklist

1. Ensure working tree is clean on `main` and version in `package.json` is bumped.
2. Run full offline verification:
   ```bash
   npm run typecheck && npm test
   ```
3. Verify tarball contents (only `dist/` + metadata, no secrets or local profiles):
   ```bash
   npm pack --dry-run
   ```
4. Publish scoped package publicly:
   ```bash
   npm publish --access public
   ```

## Documentation

The [StrideCtl Wiki](https://github.com/stridectl/stridectl/wiki) contains the project documentation, including architecture, installation, quick start, backend adapters, workspace configuration, sessions and execution, permissions and security, telemetry, development, and release information.
