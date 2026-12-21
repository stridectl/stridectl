/**
 * @stridectl/config/node — strictly read-only Node.js host adapter.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from './index.mjs'

export function parseEnvText(text) {
  const result = {}
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    let value = line.slice(eqIndex + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (key) result[key] = value
  }
  return Object.freeze(result)
}

export function readEnvFileSync(filePath) {
  if (!filePath || !existsSync(filePath)) return Object.freeze({})
  return parseEnvText(readFileSync(filePath, 'utf8'))
}

export function readProcessEnv(env = process.env) {
  return Object.freeze({ ...env })
}

export function resolveHome(env = process.env) {
  return env.HOME || env.USERPROFILE || homedir()
}

export function resolveXdg(kind, env = process.env) {
  const home = resolveHome(env)
  switch (kind) {
    case 'config': return env.XDG_CONFIG_HOME || join(home, '.config')
    case 'data': return env.XDG_DATA_HOME || join(home, '.local', 'share')
    case 'state': return env.XDG_STATE_HOME || join(home, '.local', 'state')
    case 'cache': return env.XDG_CACHE_HOME || join(home, '.cache')
    default: throw new Error(`Unknown XDG directory kind: ${kind}`)
  }
}

export function loadNodeConfig(schema, { envFilePath = null, env = process.env, cli = {} } = {}) {
  return loadConfig(schema, {
    envFile: envFilePath ? readEnvFileSync(envFilePath) : {},
    processEnv: readProcessEnv(env),
    cli
  })
}
