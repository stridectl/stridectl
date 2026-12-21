/**
 * @stridectl/config — pure, host-agnostic configuration contract.
 *
 * Strictly zero Node built-in imports and zero access to global `process`.
 */

export const REDACTED_VALUE = '[REDACTED]'

export class ConfigError extends Error {
  constructor(code, message, key = null) {
    super(message)
    this.name = 'ConfigError'
    this.code = code
    this.key = key
  }
}

export function parseInteger(raw, { key = null, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const text = typeof raw === 'number' && Number.isInteger(raw) ? String(raw) : String(raw ?? '').trim()
  if (!/^-?\d+$/.test(text)) {
    throw new ConfigError('invalid_integer', `Invalid integer for ${key ?? 'value'}: ${JSON.stringify(raw)}`, key)
  }
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError('integer_out_of_range', `Integer out of range for ${key ?? 'value'}: ${value} (expected ${min}..${max})`, key)
  }
  return value
}

const DURATION_UNITS_MS = Object.freeze({
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000
})

export function parseDurationMs(raw, { key = null, minMs = 0, maxMs = Number.MAX_SAFE_INTEGER } = {}) {
  const text = String(raw ?? '').trim()
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i)
  if (!match) {
    throw new ConfigError('invalid_duration', `Invalid duration for ${key ?? 'value'}: ${JSON.stringify(raw)}`, key)
  }
  const amount = Number(match[1])
  const unit = (match[2] || 'ms').toLowerCase()
  const ms = Math.round(amount * DURATION_UNITS_MS[unit])
  if (!Number.isFinite(ms) || ms < minMs || ms > maxMs) {
    throw new ConfigError('duration_out_of_range', `Duration out of range for ${key ?? 'value'}: ${ms}ms`, key)
  }
  return ms
}

export function parseBoolean(raw, { key = null } = {}) {
  if (typeof raw === 'boolean') return raw
  const text = String(raw ?? '').trim().toLowerCase()
  if (text === 'true' || text === '1' || text === 'yes' || text === 'on') return true
  if (text === 'false' || text === '0' || text === 'no' || text === 'off') return false
  throw new ConfigError('invalid_boolean', `Invalid boolean for ${key ?? 'value'}: ${JSON.stringify(raw)}`, key)
}

export function parseList(raw, { key = null, separator = ',', allowEmpty = true } = {}) {
  const items = Array.isArray(raw)
    ? raw.map(v => String(v).trim()).filter(Boolean)
    : String(raw ?? '').split(separator).map(v => v.trim()).filter(Boolean)
  if (!allowEmpty && items.length === 0) {
    throw new ConfigError('empty_list', `List must not be empty for ${key ?? 'value'}`, key)
  }
  return Object.freeze(items)
}

export function parseMode(raw, { key = null } = {}) {
  const text = typeof raw === 'number' && Number.isInteger(raw) ? raw.toString(8) : String(raw ?? '').trim()
  if (!/^0?[0-7]{3,4}$/.test(text)) {
    throw new ConfigError('invalid_mode', `Invalid file mode for ${key ?? 'value'}: ${JSON.stringify(raw)}`, key)
  }
  const mode = Number.parseInt(text, 8)
  if (mode < 0 || mode > 0o7777) {
    throw new ConfigError('mode_out_of_range', `File mode out of range for ${key ?? 'value'}: ${text}`, key)
  }
  return mode
}

export function parsePath(raw, { key = null, requireAbsolute = false } = {}) {
  const text = String(raw ?? '').trim()
  if (!text || text.includes('\0')) {
    throw new ConfigError('invalid_path', `Invalid path for ${key ?? 'value'}: ${JSON.stringify(raw)}`, key)
  }
  if (requireAbsolute && !text.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(text)) {
    throw new ConfigError('path_not_absolute', `Path must be absolute for ${key ?? 'value'}: ${text}`, key)
  }
  return text
}

export function parseEnum(raw, allowed, { key = null } = {}) {
  const text = String(raw ?? '').trim()
  if (!Array.isArray(allowed) || !allowed.includes(text)) {
    throw new ConfigError('invalid_enum', `Invalid value for ${key ?? 'value'}: ${JSON.stringify(raw)} (allowed: ${(allowed || []).join(', ')})`, key)
  }
  return text
}

/**
 * Resolve configuration with deterministic precedence:
 *   defaults < envFile < processEnv < cli
 * Throws ConfigError('secret_default') if a secret field specifies a default value.
 */
export function loadConfig(schema, layers = {}) {
  const envFile = layers.envFile || {}
  const processEnv = layers.processEnv || {}
  const cli = layers.cli || {}
  const resolved = {}
  const sources = {}

  for (const [key, spec] of Object.entries(schema)) {
    if (spec.secret === true && spec.default !== undefined) {
      throw new ConfigError('secret_default', `Secret configuration key "${key}" must not define a default value`, key)
    }

    const envName = spec.env || key
    let raw
    let source = 'default'

    if (Object.prototype.hasOwnProperty.call(cli, key) && cli[key] !== undefined) {
      raw = cli[key]
      source = 'cli'
    } else if (Object.prototype.hasOwnProperty.call(processEnv, envName) && processEnv[envName] !== undefined && processEnv[envName] !== '') {
      raw = processEnv[envName]
      source = 'processEnv'
    } else if (Object.prototype.hasOwnProperty.call(envFile, envName) && envFile[envName] !== undefined && envFile[envName] !== '') {
      raw = envFile[envName]
      source = 'envFile'
    } else if (spec.default !== undefined) {
      raw = spec.default
      source = 'default'
    } else if (spec.required) {
      throw new ConfigError('missing_required', `Missing required configuration key "${key}" (${envName})`, key)
    } else {
      resolved[key] = undefined
      sources[key] = 'unset'
      continue
    }

    resolved[key] = typeof spec.parse === 'function' ? spec.parse(raw, key) : raw
    sources[key] = source
  }

  return Object.freeze({
    values: Object.freeze(resolved),
    sources: Object.freeze(sources)
  })
}

export function redactSecrets(schema, values = {}) {
  const output = {}
  for (const [key, value] of Object.entries(values)) {
    if (schema[key]?.secret === true && value !== undefined && value !== null && value !== '') {
      output[key] = REDACTED_VALUE
    } else {
      output[key] = value
    }
  }
  return Object.freeze(output)
}
