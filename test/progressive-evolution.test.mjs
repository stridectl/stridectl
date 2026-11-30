import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateStageAdvancement } from '../src/runtime/progressive-evolution.ts';

test('STRIDECTL-PROGRESSIVE-EVOLUTION-001: sequential gate enforcement, fail-closed holds, and rollback guard', () => {
  const healthy = { typecheckPassed: true, buildPassed: true, testsPassed: true, health: 'healthy' };

  const ok = evaluateStageAdvancement(8, 9, healthy, { dryRun: true });
  assert.equal(ok.outcome, 'advance');
  assert.deepEqual(ok.blockedReasons, []);
  assert.match(ok.decisionSha256, /^[0-9a-f]{64}$/);

  const skip = evaluateStageAdvancement(8, 10, healthy);
  assert.equal(skip.outcome, 'hold');
  assert.deepEqual(skip.blockedReasons, ['non_sequential_stage:8->10']);

  const badTests = evaluateStageAdvancement(8, 9, { ...healthy, testsPassed: false, health: 'degraded' });
  assert.equal(badTests.outcome, 'hold');
  assert.deepEqual(badTests.blockedReasons, ['gate_failed:tests', 'unhealthy_state:degraded']);

  const blockedRb = evaluateStageAdvancement(9, 8, healthy);
  assert.equal(blockedRb.outcome, 'hold');
  assert.deepEqual(blockedRb.blockedReasons, ['rollback_not_authorized']);

  const allowedRb = evaluateStageAdvancement(9, 8, healthy, { allowRollback: true });
  assert.equal(allowedRb.outcome, 'rollback');
});
