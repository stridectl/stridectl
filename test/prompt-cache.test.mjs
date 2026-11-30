import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PromptCacheManager,
  buildPromptLayers,
  computePromptCacheKey,
  hashPromptContent,
} from '../src/runtime/prompt-cache.ts';

test('STRIDECTL-PROMPT-CACHE-001: layered content-hash key, prefix sharing, LRU eviction, and TTL expiry', () => {
  const layersA = buildPromptLayers({
    system: 'sys-v1',
    tools: 'tools-v1',
    workspace: 'ws-v1',
    task: 'task-1',
  });
  const layersB = buildPromptLayers({
    system: 'sys-v1',
    tools: 'tools-v1',
    workspace: 'ws-v1',
    task: 'task-2',
  });

  assert.equal(layersA.length, 4);
  assert.equal(layersA[0].sha256, hashPromptContent('sys-v1'));
  assert.notEqual(computePromptCacheKey(layersA), computePromptCacheKey(layersB));

  const cache = new PromptCacheManager({ maxEntries: 2, ttlMs: 1000 });
  const r1 = cache.resolve({ system: 'sys-v1', tools: 'tools-v1', task: 'task-1' }, 100);
  assert.equal(r1.hit, false);

  const r2 = cache.resolve({ system: 'sys-v1', tools: 'tools-v1', task: 'task-1' }, 200);
  assert.equal(r2.hit, true);
  assert.equal(r2.entry.hits, 1);

  const r3 = cache.resolve({ system: 'sys-v1', tools: 'tools-v1', task: 'task-2' }, 300);
  assert.equal(r3.hit, false);
  assert.equal(r3.entry.prefixHash, r1.entry.prefixHash);

  // Adding a 3rd entry evicts the oldest (task-1)
  cache.resolve({ system: 'sys-v1', tools: 'tools-v1', task: 'task-3' }, 400);
  const stats = cache.getStats();
  assert.equal(stats.size, 2);
  assert.equal(stats.evictions, 1);
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 3);

  // TTL expiry
  assert.equal(cache.pruneExpired(1400), 2);
  assert.equal(cache.getStats().size, 0);
});
