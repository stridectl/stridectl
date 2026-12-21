import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REDACTED_VALUE, ConfigError } from '../src/index.mjs'
import { loadNodeConfig } from '../src/node.mjs'
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  STRIDECTL_CONFIG_SCHEMA,
  resolveStridectlConfig,
  redactStridectlConfig
} from '../src/stridectl.mjs'

test('static purity: stridectl.mjs has zero Node built-ins, require, or process refs', () => {
  const srcPath = fileURLToPath(new URL('../src/stridectl.mjs', import.meta.url))
  const source = readFileSync(srcPath, 'utf8')
  const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  assert.doesNotMatch(codeOnly, /\bnode:[a-z0-9_/-]+\b/i)
  assert.doesNotMatch(codeOnly, /\brequire\s*\(/)
  assert.doesNotMatch(codeOnly, /\bprocess\b/)
})

test('empty-env baseline resolves safe immutable defaults including PROBE_TIMEOUT_MS=1500', () => {
  const { values, sources } = resolveStridectlConfig({})
  assert.equal(values.home, '.stridectl')
  assert.equal(values.apiUrl, 'http://127.0.0.1:4097')
  assert.equal(values.org, undefined)
  assert.equal(values.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS)
  assert.equal(values.probeTimeoutMs, 1500)
  assert.equal(values.retryAttempts, 3)
  assert.equal(values.retryDelayMs, 250)
  assert.equal(values.retryFactor, 2)
  assert.equal(values.busTimeoutMs, 5000)
  assert.equal(values.quotaLockTimeoutMs, 5000)
  assert.equal(values.bindHost, '127.0.0.1')
  assert.equal(values.bindPort, 0)
  assert.equal(values.token, undefined)
  assert.equal(values.providerApiKey, undefined)
  assert.equal(sources.probeTimeoutMs, 'default')
  assert.equal(Object.isFrozen(values), true)
})

test('precedence order is defaults < .env < process.env < cli', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stridectl-adopt-'))
  try {
    const envPath = join(dir, '.env')
    writeFileSync(envPath, 'STRIDECTL_PROBE_TIMEOUT_MS=2500\nSTRIDECTL_BIND_PORT=5001\n')
    const loaded = loadNodeConfig(STRIDECTL_CONFIG_SCHEMA, {
      envFilePath: envPath,
      env: { STRIDECTL_BIND_PORT: '5002' },
      cli: { bindPort: '5003' }
    })
    assert.equal(loaded.values.probeTimeoutMs, 2500)
    assert.equal(loaded.sources.probeTimeoutMs, 'envFile')
    assert.equal(loaded.values.bindPort, 5003)
    assert.equal(loaded.sources.bindPort, 'cli')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('malformed values fail closed', () => {
  assert.throws(() => resolveStridectlConfig({ processEnv: { STRIDECTL_PROBE_TIMEOUT_MS: 'nope' } }), ConfigError)
  assert.throws(() => resolveStridectlConfig({ processEnv: { STRIDECTL_BIND_PORT: '99999' } }), ConfigError)
  assert.throws(() => resolveStridectlConfig({ processEnv: { STRIDECTL_API_URL: 'ftp://invalid' } }), /Invalid apiUrl/)
})

test('secret keys have no defaults and are redacted cleanly', () => {
  assert.equal(STRIDECTL_CONFIG_SCHEMA.token.secret, true)
  assert.equal(STRIDECTL_CONFIG_SCHEMA.token.default, undefined)
  assert.equal(STRIDECTL_CONFIG_SCHEMA.providerApiKey.secret, true)
  assert.equal(STRIDECTL_CONFIG_SCHEMA.providerApiKey.default, undefined)

  const { values } = resolveStridectlConfig({
    processEnv: {
      STRIDECTL_TOKEN: 'tok-live-secret',
      STRIDECTL_PROVIDER_API_KEY: 'key-live-secret'
    }
  })
  const redacted = redactStridectlConfig(values)
  assert.equal(redacted.token, REDACTED_VALUE)
  assert.equal(redacted.providerApiKey, REDACTED_VALUE)
  assert.equal(redacted.bindHost, '127.0.0.1')
})
