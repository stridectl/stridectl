import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSessionAutomation } from '../src/runtime/session-automation.ts';

test('STRIDECTL-SESSION-AUTOMATION-001: deterministic, fail-closed, in-flight protected automation', () => {
  const nowMs = 10_000_000;
  const decisions = evaluateSessionAutomation(
    [
      { sessionId: 's-working', state: 'working', turnCount: 99, lastActiveAtMs: 0 },
      { sessionId: 's-compact', state: 'idle', turnCount: 25, lastActiveAtMs: nowMs - 1000 },
      { sessionId: 's-archive', state: 'idle', turnCount: 3, lastActiveAtMs: nowMs - 500_000 },
      { sessionId: 's-bad', state: 'corrupted', turnCount: 1, lastActiveAtMs: nowMs },
    ],
    { maxTurns: 20, maxIdleMs: 60_000, dryRun: true },
    nowMs,
  );

  assert.deepEqual(
    decisions.map((d) => [d.sessionId, d.action, d.reason]),
    [
      ['s-archive', 'archive', 'idle_ttl_exceeded'],
      ['s-bad', 'skip', 'invalid_state:corrupted'],
      ['s-compact', 'compact', 'turn_threshold_reached'],
      ['s-working', 'skip', 'in_flight_protected'],
    ],
  );
  assert.ok(decisions.every((d) => d.dryRun === true && /^[0-9a-f]{64}$/.test(d.idempotencyKey)));
});
