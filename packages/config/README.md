# `@stridectl/config` (Pilot)

Host-agnostic, fail-closed configuration contract for stridectl.

## Entrypoints

- **`@stridectl/config`** (`./src/index.mjs`): Pure root export with zero Node.js built-in imports (`node:*`), zero `require(`, and zero `process` or filesystem/OS references.
- **`@stridectl/config/node`** (`./src/node.mjs`): Strictly read-only Node.js host adapter (`parseEnvText`, `readEnvFileSync`, `readProcessEnv`, `resolveHome`, `resolveXdg`, `loadNodeConfig`).

## Precedence Order

Deterministic resolution from lowest to highest precedence:

```
defaults < .env (envFile) < process.env (processEnv) < cli
```

- Secret keys (`secret: true`) are **forbidden** from defining a `default` value (`ConfigError('secret_default')`).
- Use `redactSecrets(schema, values)` before logging or serializing resolved configs.
- Defaults, resolved `values`, and `sources` are frozen with `Object.freeze()`.

## Fail-Closed Parsers

| Parser | Accepted Input | Failure Mode |
| --- | --- | --- |
| `parseInteger(raw, { min, max })` | Safe integers within bounds | `ConfigError('invalid_integer' \| 'integer_out_of_range')` |
| `parseDurationMs(raw, { minMs, maxMs })` | `<number>(ms\|s\|m\|h\|d)` | `ConfigError('invalid_duration' \| 'duration_out_of_range')` |
| `parseBoolean(raw)` | `true/false`, `1/0`, `yes/no`, `on/off` | `ConfigError('invalid_boolean')` |
| `parseList(raw, { separator, allowEmpty })` | CSV string or array | `ConfigError('empty_list')` |
| `parseMode(raw)` | 3–4 digit octal string (`0600`) | `ConfigError('invalid_mode' \| 'mode_out_of_range')` |
| `parsePath(raw, { requireAbsolute })` | Non-empty path without NUL bytes | `ConfigError('invalid_path' \| 'path_not_absolute')` |
| `parseEnum(raw, allowed)` | Exact member of `allowed` | `ConfigError('invalid_enum')` |

## Variable Reference Matrix

### `STRIDECTL_CONFIG_SCHEMA` (`./src/stridectl.mjs`, `resolveStridectlConfig`)

| Variable | Field | Default | Type / Constraints |
| --- | --- | --- | --- |
| `STRIDECTL_HOME` | `home` | `.stridectl` | Path |
| `STRIDECTL_API_URL` | `apiUrl` | `http://127.0.0.1:4097` | HTTP(S) URL |
| `STRIDECTL_PROBE_TIMEOUT_MS` | `probeTimeoutMs` | `1500` | Duration `100ms..60s` |
| `STRIDECTL_RETRY_ATTEMPTS` | `retryAttempts` | `3` | Integer `0..20` |
| `STRIDECTL_RETRY_DELAY_MS` | `retryDelayMs` | `250` | Duration `0..60s` |
| `STRIDECTL_RETRY_FACTOR` | `retryFactor` | `2` | Integer `1..10` |
| `STRIDECTL_BUS_TIMEOUT_MS` | `busTimeoutMs` | `5000` | Duration `100ms..120s` |
| `STRIDECTL_QUOTA_LOCK_TIMEOUT_MS` | `quotaLockTimeoutMs` | `5000` | Duration `100ms..120s` |
| `STRIDECTL_BIND_HOST` | `bindHost` | `127.0.0.1` | Host string |
| `STRIDECTL_BIND_PORT` | `bindPort` | `0` | Integer `0..65535` |
| `STRIDECTL_TOKEN` | `token` | *(none — secret)* | Secret string (never defaulted) |
| `STRIDECTL_PROVIDER_API_KEY` | `providerApiKey` | *(none — secret)* | Secret string (never defaulted) |

This package intentionally hosts **no** `STRIDENET_*` domain schemas; those belong
to the stridenet stack, not to stridectl.

## Verification

```bash
node --test packages/config/test/*.test.mjs
```
(or `npm run test:config` from the repository root)
