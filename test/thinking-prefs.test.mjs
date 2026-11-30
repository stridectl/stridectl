import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveThinkingPreferences } from '../src/runtime/thinking-prefs.ts';

test('STRIDECTL-THINKING-PREFS-001: deterministic precedence and fail-closed capability gating', () => {
  assert.deepEqual(resolveThinkingPreferences({}), { level: 'low', source: 'baseline' });
  assert.deepEqual(
    resolveThinkingPreferences({ profileDefault: 'medium' }),
    { level: 'medium', source: 'profile' },
  );
  assert.deepEqual(
    resolveThinkingPreferences({ explicitOverride: 'high', profileDefault: 'medium' }),
    { level: 'high', source: 'override' },
  );

  // Unknown level fails closed
  assert.throws(() => resolveThinkingPreferences({ explicitOverride: 'turbo' }), /ERR_INVALID_THINKING_LEVEL/);

  // Unsupported level for runtime/model fails closed
  assert.throws(
    () => resolveThinkingPreferences({ explicitOverride: 'max', supportedLevels: ['off', 'low', 'medium'] }),
    /ERR_UNSUPPORTED_THINKING_LEVEL/,
  );
});
