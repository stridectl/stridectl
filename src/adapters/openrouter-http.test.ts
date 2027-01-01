// Proposed L2D v2.1 provider tests: distinct id, delegated:false, keystore-only auth,
// Stage 2 grant/no-grant paths. No live provider or key value.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenRouterHTTPAdapter, Stage2RequiredError } from './openrouter-http.js'
import { readKeystorePreflight } from './keystore.js'

const grant = {
  authorized: true,
  lease_id: 'lease-1',
  fencing_generation: 7,
  allowlist_sha256: 'sha256:test',
  worktree_path: '/repo/wt',
  worktree_branch: 'l2d/run-1',
  base_HEAD: 'base1',
  report_hash: 'hash',
  expires_at: new Date(Date.now() + 60000).toISOString(),
}

test('provider id is distinct and delegated is false for direct HTTP', async () => {
  const adapter = new OpenRouterHTTPAdapter()
  assert.equal(adapter.id, 'openrouter-http')
  const auth = await adapter.checkAuthentication()
  assert.equal(auth.delegated, false)
})

test('keystore preflight exposes booleans/mode only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'l2d-keystore-'))
  const path = join(dir, 'keys.json')
  await writeFile(path, JSON.stringify({ openrouter: 'do-not-return-this-value' }))
  await chmod(path, 0o600)
  const result = await readKeystorePreflight('openrouter', path)
  assert.equal(result.configured, true)
  assert.equal(result.mode, '600')
  assert.equal('value' in result, false)
  assert.equal(JSON.stringify(result).includes('do-not-return-this-value'), false)
})

test('execute fails closed without a Stage 2 grant', async () => {
  const adapter = new OpenRouterHTTPAdapter()
  await assert.rejects(() => adapter.execute({ prompt: 'x' }), Stage2RequiredError)
})

test('execute accepts a bound grant and invokes the injected executor', async () => {
  let called = 0
  const adapter = new OpenRouterHTTPAdapter(async (request) => {
    called += 1
    return { executionId: 'exec-1', backendId: 'openrouter-http' }
  })
  const execution = await adapter.execute({ prompt: 'x', stage2Grant: grant, stage2Expected: grant })
  assert.equal(called, 1)
  assert.equal(execution.executionId, 'exec-1')
})

test('execute rejects a mismatched grant binding', async () => {
  const adapter = new OpenRouterHTTPAdapter()
  await assert.rejects(
    () => adapter.execute({ prompt: 'x', stage2Grant: { ...grant, lease_id: 'lease-other' }, stage2Expected: grant }),
    /stage2_grant_lease_mismatch/
  )
})

test('stream fails closed without a Stage 2 grant', async () => {
  const adapter = new OpenRouterHTTPAdapter()
  await assert.rejects(async () => {
    for await (const _event of adapter.stream({} as never)) void _event
  }, Stage2RequiredError)
})

test('stream accepts a bound grant and invokes the injected stream executor', async () => {
  let events = 0
  const adapter = new OpenRouterHTTPAdapter(
    async () => ({ executionId: 'exec-1', backendId: 'openrouter-http' }),
    async function* () {
      events += 1
      yield { type: 'text', text: 'ok' } as never
    },
  )
  const execution = await adapter.execute({ prompt: 'x', stage2Grant: grant, stage2Expected: grant })
  for await (const _event of adapter.stream(execution)) void _event
  assert.equal(events, 1)
})
