import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  resolveStridectlConfig
} from '../packages/config/src/stridectl.mjs';

const backendsSrc = readFileSync(
  fileURLToPath(new URL('../src/adapters/backends.ts', import.meta.url)),
  'utf8'
);
const discoverSrc = readFileSync(
  fileURLToPath(new URL('../src/runtime/discover.ts', import.meta.url)),
  'utf8'
);

test('backends adapter forwards probeTimeoutMs end-to-end (no dead variable)', () => {
  // The superseded design computed `_probeTimeoutMs` but never used it.
  assert.doesNotMatch(backendsSrc, /_probeTimeoutMs/);

  // Options surface accepts the override with the shared default.
  assert.match(backendsSrc, /probeTimeoutMs\?: number/);
  assert.match(backendsSrc, /options\.probeTimeoutMs \?\? PROBE_TIMEOUT_MS/);

  // The resolved timeout reaches both probe helpers.
  assert.match(backendsSrc, /locateInPath\(spec\.binary, env, probeTimeoutMs\)/);
  assert.match(backendsSrc, /probeVersion\(binaryPath, env, probeTimeoutMs\)/);
  assert.match(backendsSrc, /timeout: probeTimeoutMs/);
});

test('runtime discover forwards probeTimeoutMs to every probeBinary call', () => {
  assert.match(discoverSrc, /discoverEnvironment\(options\?: \{ probeTimeoutMs\?: number \}\)/);
  assert.match(discoverSrc, /options\?\.probeTimeoutMs \?\? PROBE_TIMEOUT_MS/);

  for (const bin of ['uv', 'opencode', 'goose', 'codex']) {
    assert.match(
      discoverSrc,
      new RegExp(`probeBinary\\("${bin}", probeTimeoutMs\\)`),
      `probeBinary("${bin}") must forward the resolved timeout`
    );
  }
  assert.match(discoverSrc, /timeout: probeTimeoutMs/);
  assert.doesNotMatch(discoverSrc, /_probeTimeoutMs/);
});

test('config schema default probeTimeoutMs matches the runtime probe default', () => {
  assert.equal(DEFAULT_PROBE_TIMEOUT_MS, 1500);
  const { values, sources } = resolveStridectlConfig({});
  assert.equal(values.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
  assert.equal(sources.probeTimeoutMs, 'default');

  const override = resolveStridectlConfig({ processEnv: { STRIDECTL_PROBE_TIMEOUT_MS: '2500' } });
  assert.equal(override.values.probeTimeoutMs, 2500);
  assert.equal(override.sources.probeTimeoutMs, 'processEnv');
});
