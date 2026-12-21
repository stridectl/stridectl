import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  REDACTED_VALUE,
  ConfigError,
  parseInteger,
  parseDurationMs,
  parseBoolean,
  parseList,
  parseMode,
  parsePath,
  parseEnum,
  loadConfig,
  redactSecrets
} from '../src/index.mjs'
import {
  parseEnvText,
  readEnvFileSync,
  resolveHome,
  resolveXdg,
  loadNodeConfig
} from '../src/node.mjs'

test('static purity: pure root entrypoint has zero Node built-ins, require, process, or fs/os refs', () => {
  const indexPath = fileURLToPath(new URL('../src/index.mjs', import.meta.url))
  const source = readFileSync(indexPath, 'utf8')
  const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  assert.doesNotMatch(codeOnly, /\bnode:[a-z0-9_/-]+\b/i)
  assert.doesNotMatch(codeOnly, /\bfrom\s+['"](fs|path|os|child_process|crypto)['"]/)
  assert.doesNotMatch(codeOnly, /\brequire\s*\(/)
  assert.doesNotMatch(codeOnly, /\bprocess\b/)
  assert.doesNotMatch(codeOnly, /\b(readFileSync|writeFileSync|existsSync|homedir)\b/)
})

test('fail-closed parsers validate valid and malformed inputs', () => {
  assert.equal(parseInteger('42', { min: 1, max: 100 }), 42)
  assert.throws(() => parseInteger('abc'), ConfigError)
  assert.throws(() => parseInteger('0', { min: 1 }), ConfigError)

  assert.equal(parseDurationMs('2s'), 2000)
  assert.equal(parseDurationMs('5m'), 300_000)
  assert.equal(parseDurationMs('1h'), 3_600_000)
  assert.throws(() => parseDurationMs('invalid'), ConfigError)

  assert.equal(parseBoolean('true'), true)
  assert.equal(parseBoolean('0'), false)
  assert.throws(() => parseBoolean('maybe'), ConfigError)

  assert.deepEqual(parseList('a, b, c'), ['a', 'b', 'c'])
  assert.throws(() => parseList(' , ', { allowEmpty: false }), ConfigError)

  assert.equal(parseMode('0600'), 0o600)
  assert.throws(() => parseMode('0999'), ConfigError)

  assert.equal(parsePath('/tmp/test', { requireAbsolute: true }), '/tmp/test')
  assert.throws(() => parsePath('relative/path', { requireAbsolute: true }), ConfigError)

  assert.equal(parseEnum('aes-256-gcm', ['aes-256-gcm', 'chacha20-poly1305']), 'aes-256-gcm')
  assert.throws(() => parseEnum('des', ['aes-256-gcm']), ConfigError)
})

test('precedence order is defaults < envFile < processEnv < cli', () => {
  const schema = {
    port: { env: 'APP_PORT', default: 1000, parse: (v, k) => parseInteger(v, { key: k }) }
  }
  assert.equal(loadConfig(schema).values.port, 1000)
  assert.equal(loadConfig(schema, { envFile: { APP_PORT: '2000' } }).values.port, 2000)
  assert.equal(loadConfig(schema, { envFile: { APP_PORT: '2000' }, processEnv: { APP_PORT: '3000' } }).values.port, 3000)
  assert.equal(loadConfig(schema, { envFile: { APP_PORT: '2000' }, processEnv: { APP_PORT: '3000' }, cli: { port: '4000' } }).values.port, 4000)
})

test('secret_default prohibition and redactSecrets()', () => {
  assert.throws(
    () => loadConfig({ apiKey: { env: 'API_KEY', secret: true, default: 'hardcoded' } }),
    err => err instanceof ConfigError && err.code === 'secret_default'
  )

  const schema = {
    apiKey: { env: 'API_KEY', secret: true },
    host: { env: 'HOST', default: 'localhost' }
  }
  const { values } = loadConfig(schema, { processEnv: { API_KEY: 'super-secret' } })
  const redacted = redactSecrets(schema, values)
  assert.equal(redacted.apiKey, REDACTED_VALUE)
  assert.equal(redacted.host, 'localhost')
  assert.equal(Object.isFrozen(values), true)
  assert.equal(Object.isFrozen(redacted), true)
})

test('node adapter reads env files, resolves HOME/XDG, and stays read-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stridectl-cfg-'))
  try {
    assert.deepEqual(readEnvFileSync(join(dir, 'missing.env')), {})
    const envPath = join(dir, '.env')
    writeFileSync(envPath, '# comment\nAPP_CONCURRENCY="8"\nAPP_MODE="review"\n')
    const parsed = parseEnvText('A=1\nB="two"\n')
    assert.equal(parsed.A, '1')
    assert.equal(parsed.B, 'two')

    const schema = {
      concurrency: { env: 'APP_CONCURRENCY', default: 1, parse: (v, k) => parseInteger(v, { key: k, min: 1, max: 64 }) },
      mode: { env: 'APP_MODE', default: 'plan', parse: (v, k) => parseEnum(v, ['plan', 'review'], { key: k }) }
    }
    const loaded = loadNodeConfig(schema, { envFilePath: envPath, env: {} })
    assert.equal(loaded.values.concurrency, 8)
    assert.equal(loaded.sources.concurrency, 'envFile')
    assert.equal(resolveHome({ HOME: '/custom/home' }), '/custom/home')
    assert.equal(resolveXdg('state', { HOME: '/custom/home' }), '/custom/home/.local/state')
    assert.equal(resolveXdg('state', { XDG_STATE_HOME: '/opt/state', HOME: '/custom/home' }), '/opt/state')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('package surface has zero stridenet-* domain schema leakage', async () => {
  const indexPath = fileURLToPath(new URL('../src/index.mjs', import.meta.url))
  const source = readFileSync(indexPath, 'utf8')
  assert.doesNotMatch(source, /STRIDENET_/)
  assert.doesNotMatch(source, /KERNEL_LIMITS_SCHEMA|VAULT_CONFIG_SCHEMA|resolveKernelLimits|resolveVaultConfig/)
  const module = await import('../src/index.mjs')
  assert.deepEqual(
    Object.keys(module).filter((k) => /kernel|vault|stridenet/i.test(k)),
    []
  )
})
