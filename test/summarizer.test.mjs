import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeSession } from '../src/runtime/summarizer.ts';

test('STRIDECTL-SUMMARIZATION-001: deterministic extraction, redaction, and reuse detection', () => {
  const turns = [
    { role: 'user', content: 'Work on STRIDECTL-SUMMARIZATION-001 in /home/sunilkr/Code/stridectl/src/runtime/summarizer.ts' },
    { role: 'assistant', content: 'ACCEPTED design; token sk-secret1234567890abcdef must not leak' },
    { role: 'tool', content: 'BLOCKED on missing fixture' },
  ];

  const s1 = summarizeSession(turns, { nowIso: '2026-11-30T12:00:00.000Z' });
  const s2 = summarizeSession(turns, { nowIso: '2026-11-30T12:00:00.000Z', priorSummarySha256: s1.summarySha256 });

  assert.equal(s1.summarySha256, s2.summarySha256);
  assert.equal(s1.reused, false);
  assert.equal(s2.reused, true);
  assert.deepEqual(s1.taskIds, ['STRIDECTL-SUMMARIZATION-001']);
  assert.deepEqual(s1.filePaths, ['/home/sunilkr/Code/stridectl/src/runtime/summarizer.ts']);
  assert.equal(s1.decisions.length, 1);
  assert.equal(s1.blockers.length, 1);
  assert.ok(!s1.markdown.includes('sk-secret1234567890abcdef'));
  assert.ok(s1.markdown.includes('[REDACTED]'));
});
