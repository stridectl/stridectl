/**
 * Typed operational configuration schema for stridectl built on @stridectl/config.
 *
 * Pure module (zero Node built-ins, zero global `process` access).
 */
import {
  loadConfig,
  parseDurationMs,
  parseInteger,
  parsePath,
  redactSecrets
} from './index.mjs'

export const DEFAULT_PROBE_TIMEOUT_MS = 1500

export const STRIDECTL_CONFIG_SCHEMA = Object.freeze({
  home: Object.freeze({
    env: 'STRIDECTL_HOME',
    default: '.stridectl',
    parse: (v, k) => parsePath(v, { key: k })
  }),
  apiUrl: Object.freeze({
    env: 'STRIDECTL_API_URL',
    default: 'http://127.0.0.1:4097',
    parse: (v, k) => {
      const text = String(v ?? '').trim()
      if (!/^https?:\/\/\S+$/.test(text)) {
        throw new Error(`Invalid apiUrl for ${k}: ${JSON.stringify(v)}`)
      }
      return text
    }
  }),
  org: Object.freeze({
    env: 'STRIDECTL_ORG',
    required: false,
    parse: (v) => String(v ?? '').trim() || undefined
  }),
  probeTimeoutMs: Object.freeze({
    env: 'STRIDECTL_PROBE_TIMEOUT_MS',
    default: DEFAULT_PROBE_TIMEOUT_MS,
    parse: (v, k) => parseDurationMs(v, { key: k, minMs: 100, maxMs: 60_000 })
  }),
  retryAttempts: Object.freeze({
    env: 'STRIDECTL_RETRY_ATTEMPTS',
    default: 3,
    parse: (v, k) => parseInteger(v, { key: k, min: 0, max: 20 })
  }),
  retryDelayMs: Object.freeze({
    env: 'STRIDECTL_RETRY_DELAY_MS',
    default: 250,
    parse: (v, k) => parseDurationMs(v, { key: k, minMs: 0, maxMs: 60_000 })
  }),
  retryFactor: Object.freeze({
    env: 'STRIDECTL_RETRY_FACTOR',
    default: 2,
    parse: (v, k) => parseInteger(v, { key: k, min: 1, max: 10 })
  }),
  busTimeoutMs: Object.freeze({
    env: 'STRIDECTL_BUS_TIMEOUT_MS',
    default: 5000,
    parse: (v, k) => parseDurationMs(v, { key: k, minMs: 100, maxMs: 120_000 })
  }),
  quotaLockTimeoutMs: Object.freeze({
    env: 'STRIDECTL_QUOTA_LOCK_TIMEOUT_MS',
    default: 5000,
    parse: (v, k) => parseDurationMs(v, { key: k, minMs: 100, maxMs: 120_000 })
  }),
  bindHost: Object.freeze({
    env: 'STRIDECTL_BIND_HOST',
    default: '127.0.0.1',
    parse: (v) => String(v ?? '').trim()
  }),
  bindPort: Object.freeze({
    env: 'STRIDECTL_BIND_PORT',
    default: 0,
    parse: (v, k) => parseInteger(v, { key: k, min: 0, max: 65535 })
  }),
  token: Object.freeze({
    env: 'STRIDECTL_TOKEN',
    secret: true,
    required: false,
    parse: (v) => String(v)
  }),
  providerApiKey: Object.freeze({
    env: 'STRIDECTL_PROVIDER_API_KEY',
    secret: true,
    required: false,
    parse: (v) => String(v)
  })
})

export function resolveStridectlConfig(layers = {}) {
  return loadConfig(STRIDECTL_CONFIG_SCHEMA, layers)
}

export function redactStridectlConfig(values = {}) {
  return redactSecrets(STRIDECTL_CONFIG_SCHEMA, values)
}
