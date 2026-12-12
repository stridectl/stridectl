import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { resolveOpenCodeExecutable, createBackendAdapter } from '../src/adapters/backends.ts';
import { prepareEngineSpawn } from '../src/runtime/spawner.ts';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'stridectl-r5-opencode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const stridectlHome = join(root, 'stridectl-home');
  const makeBin = async (path, mode = 0o755, body = '#!/bin/sh\n[ "$1" = "--version" ] && echo fixture-1.0\nexit 0\n') => {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, body, 'utf8');
    await chmod(path, mode);
    return path;
  };
  const env = (extra = {}) => ({ HOME: home, STRIDECTL_HOME: stridectlHome, PATH: '', ...extra });
  return { root, home, stridectlHome, makeBin, env };
}

test('R5-01 OPENCODE_BIN override takes precedence and spawner uses it', async (t) => {
  const f = await fixture(t);
  const override = await f.makeBin(join(f.root, 'override bin', 'opencode'));
  const resolution = await resolveOpenCodeExecutable({ env: f.env({ OPENCODE_BIN: override }) });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.source, 'override');
  assert.equal(resolution.binPath, override);
  const plan = await prepareEngineSpawn({ baseDir: f.stridectlHome, extraEnv: { HOME: f.home, PATH: '', OPENCODE_BIN: override } });
  assert.equal(plan.binary, override);
});

test('R5-02 invalid OPENCODE_BIN fails closed even when sandbox and PATH are valid', async (t) => {
  const f = await fixture(t);
  await f.makeBin(join(f.stridectlHome, 'bin', 'opencode'));
  const pathBin = await f.makeBin(join(f.root, 'path', 'opencode'));
  const env = f.env({ OPENCODE_BIN: join(f.root, 'missing', 'opencode'), PATH: join(f.root, 'path') });
  const resolution = await resolveOpenCodeExecutable({ env });
  assert.equal(resolution.ok, false);
  assert.equal(resolution.reason, 'invalid_opencode_bin');
  await assert.rejects(
    prepareEngineSpawn({ baseDir: f.stridectlHome, extraEnv: { ...env, PATH: join(f.root, 'path') } }),
    (error) => error.code === 'invalid_opencode_bin' && error.resolution.reason === 'invalid_opencode_bin'
  );
  assert.ok(pathBin);
});

test('R5-03 non-executable sandbox and PATH candidates are rejected', async (t) => {
  const f = await fixture(t);
  await f.makeBin(join(f.stridectlHome, 'bin', 'opencode'), 0o644);
  await f.makeBin(join(f.root, 'path', 'opencode'), 0o644);
  const resolution = await resolveOpenCodeExecutable({ env: f.env({ PATH: join(f.root, 'path') }) });
  assert.equal(resolution.ok, false);
  assert.equal(resolution.reason, 'opencode_not_found');
  assert.ok(resolution.checked.some((item) => item.source === 'stridectl_sandbox'));
  assert.ok(resolution.skipped.some((item) => item.status === 'not_executable'));
});

test('R5-04 PATH skips opencode2 wrapper and selects the next executable', async (t) => {
  const f = await fixture(t);
  const wrapper = await f.makeBin(join(f.root, 'wrapper', 'opencode'), 0o755, '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n');
  const valid = await f.makeBin(join(f.root, 'valid', 'opencode'));
  const resolution = await resolveOpenCodeExecutable({ env: f.env({ PATH: [join(f.root, 'wrapper'), join(f.root, 'valid')].join(delimiter) }) });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.binPath, valid);
  assert.ok(resolution.skipped.some((item) => item.candidate === wrapper && item.status === 'self_referential_wrapper'));
});

test('R5-05 resolver ordering is sandbox, PATH, then legacy fallback', async (t) => {
  const f = await fixture(t);
  const sandbox = await f.makeBin(join(f.stridectlHome, 'bin', 'opencode'));
  const pathBin = await f.makeBin(join(f.root, 'path', 'opencode'));
  const legacy = await f.makeBin(join(f.home, '.opencode', 'bin', 'opencode'));
  const sandboxResult = await resolveOpenCodeExecutable({ env: f.env({ PATH: join(f.root, 'path') }) });
  assert.equal(sandboxResult.binPath, sandbox);
  await rm(sandbox);
  const pathResult = await resolveOpenCodeExecutable({ env: f.env({ PATH: join(f.root, 'path') }) });
  assert.equal(pathResult.binPath, pathBin);
  await rm(pathBin);
  const legacyResult = await resolveOpenCodeExecutable({ env: f.env() });
  assert.equal(legacyResult.ok, true);
  assert.equal(legacyResult.source, 'legacy_fallback');
  assert.equal(legacyResult.binPath, legacy);
});

test('R5-06 backend discovery follows canonical OpenCode resolution', async (t) => {
  const f = await fixture(t);
  const pathBin = await f.makeBin(join(f.root, 'path', 'opencode'));
  const adapter = createBackendAdapter('opencode', { homeDir: f.home, env: f.env({ PATH: join(f.root, 'path') }) });
  const info = await adapter.discover();
  assert.equal(info.installed, true);
  assert.equal(info.binaryPath, pathBin);
  assert.equal(info.source, 'path');
});


test('R5-07 resolver canonicalizes a valid symlink target', async (t) => {
  const f = await fixture(t);
  const target = await f.makeBin(join(f.root, 'real', 'opencode'));
  const link = join(f.root, 'link', 'opencode');
  await mkdir(join(f.root, 'link'), { recursive: true });
  await symlink(target, link);
  const resolution = await resolveOpenCodeExecutable({ env: f.env({ OPENCODE_BIN: link }) });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.binPath, link);
  assert.equal(resolution.realPath, await realpath(target));
});

test('R5-08 whitespace-only OPENCODE_BIN is unset and sandbox wins', async (t) => {
  const f = await fixture(t);
  const sandbox = await f.makeBin(join(f.stridectlHome, 'bin', 'opencode'));
  const resolution = await resolveOpenCodeExecutable({ env: f.env({ OPENCODE_BIN: '   ' }) });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.source, 'stridectl_sandbox');
  assert.equal(resolution.binPath, sandbox);
  assert.equal(resolution.checked[0].source, 'stridectl_sandbox');
});

test('R5-09 self-referential OPENCODE_BIN wrapper fails closed without fallback', async (t) => {
  const f = await fixture(t);
  const wrapper = await f.makeBin(join(f.root, 'override', 'opencode'), 0o755, '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n');
  await f.makeBin(join(f.stridectlHome, 'bin', 'opencode'));
  const resolution = await resolveOpenCodeExecutable({ env: f.env({ OPENCODE_BIN: wrapper }) });
  assert.equal(resolution.ok, false);
  assert.equal(resolution.reason, 'invalid_opencode_bin');
  assert.deepEqual(resolution.checked.map((item) => item.source), ['override']);
  assert.equal(resolution.skipped[0].status, 'self_referential_wrapper');
  assert.equal(resolution.skipped[0].source, 'override');
});

test('R5-10 self-referential sandbox wrapper is skipped for PATH', async (t) => {
  const f = await fixture(t);
  const wrapper = await f.makeBin(join(f.stridectlHome, 'bin', 'opencode'), 0o755, '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n');
  const pathBin = await f.makeBin(join(f.root, 'path', 'opencode'));
  const resolution = await resolveOpenCodeExecutable({ env: f.env({ PATH: join(f.root, 'path') }) });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.binPath, pathBin);
  assert.deepEqual(resolution.checked.map((item) => item.source), ['stridectl_sandbox', 'path']);
  assert.ok(resolution.skipped.some((item) => item.candidate === wrapper && item.source === 'stridectl_sandbox' && item.status === 'self_referential_wrapper'));
});

test('R5-11 self-referential legacy wrapper is skipped and reported', async (t) => {
  const f = await fixture(t);
  const wrapper = await f.makeBin(join(f.home, '.opencode', 'bin', 'opencode'), 0o755, '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n');
  const resolution = await resolveOpenCodeExecutable({ env: f.env() });
  assert.equal(resolution.ok, false);
  assert.equal(resolution.reason, 'self_referential_wrapper');
  assert.ok(resolution.checked.some((item) => item.candidate === wrapper && item.source === 'legacy_fallback'));
  assert.ok(resolution.skipped.some((item) => item.candidate === wrapper && item.source === 'legacy_fallback' && item.status === 'self_referential_wrapper'));
});

test('R5-12 rejected sandbox, PATH, and legacy candidates have ordered checked/skipped diagnostics', async (t) => {
  const f = await fixture(t);
  const sandbox = await f.makeBin(join(f.stridectlHome, 'bin', 'opencode'), 0o644);
  const pathDir = join(f.root, 'path');
  const pathCandidate = await f.makeBin(join(pathDir, 'opencode'), 0o644);
  const legacy = await f.makeBin(join(f.home, '.opencode', 'bin', 'opencode'), 0o644);
  const resolution = await resolveOpenCodeExecutable({ env: f.env({ PATH: pathDir }) });
  assert.equal(resolution.ok, false);
  assert.equal(resolution.reason, 'opencode_not_found');
  assert.deepEqual(resolution.checked.map((item) => item.source), ['stridectl_sandbox', 'path', 'legacy_fallback']);
  for (const [candidate, source] of [[sandbox, 'stridectl_sandbox'], [pathCandidate, 'path'], [legacy, 'legacy_fallback']]) {
    assert.ok(resolution.checked.some((item) => item.candidate === candidate && item.source === source));
    assert.ok(resolution.skipped.some((item) => item.candidate === candidate && item.source === source && item.status === 'not_executable'));
  }
});

test('R5-13 missing sandbox and legacy candidates are recorded as not_found', async (t) => {
  const f = await fixture(t);
  const resolution = await resolveOpenCodeExecutable({ env: f.env() });
  assert.equal(resolution.ok, false);
  assert.deepEqual(resolution.checked.map((item) => item.source), ['stridectl_sandbox', 'legacy_fallback']);
  assert.deepEqual(resolution.skipped.map((item) => item.status), ['not_found', 'not_found']);
});
