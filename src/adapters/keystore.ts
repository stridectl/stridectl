// L2D v2.2 keystore preflight: reports booleans/mode only and never returns key values.
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface KeystorePreflight {
  configured: boolean
  mode: string | null
}

export async function readKeystorePreflight(
  provider: string,
  baseDir = homedir()
): Promise<KeystorePreflight> {
  const keystorePath = baseDir.endsWith('.json') ? baseDir : join(baseDir, 'keys.json')
  try {
    const [content, info] = await Promise.all([readFile(keystorePath, 'utf8'), stat(keystorePath)])
    const mode = (info.mode & 0o777).toString(8)
    if ((info.mode & 0o077) !== 0) return { configured: false, mode }
    const keys = JSON.parse(content) as Record<string, unknown>
    const configured = typeof keys[provider] === 'string' && keys[provider].length > 0
    return { configured, mode }
  } catch {
    return { configured: false, mode: null }
  }
}