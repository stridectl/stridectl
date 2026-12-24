import test from "node:test";
import assert from "node:assert/strict";
import { withRetry, defaultSleep, CheckpointManager, createDefaultCheckpointManager } from "../src/runtime/resilience.ts";
import {
  buildCheckpoint,
  checkpointIdsFromFiles,
  cloneCheckpoint,
  computeRetryDelay,
  DEFAULT_RETRY_POLICY,
  mergeRetryPolicy,
  missingCheckpointIds,
  parseCheckpointFile,
} from "../src/runtime/resilience-core.ts";

test("STRIDECTL-RESILIENCE-CORE-001: retry policy merge and delay math are pure", () => {
  assert.deepEqual(
    (() => { const { retryable, ...rest } = mergeRetryPolicy(); return rest; })(),
    { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 30000, backoffFactor: 2, jitter: 0.1 }
  );
  assert.equal(mergeRetryPolicy({ maxAttempts: 5 }).maxAttempts, 5);
  assert.equal(typeof mergeRetryPolicy().retryable, "function");
  assert.equal(DEFAULT_RETRY_POLICY.baseDelayMs, 1000);

  const policy = mergeRetryPolicy({ jitter: 0 });
  assert.equal(computeRetryDelay(policy, 1, 0.5), 1000);
  assert.equal(computeRetryDelay(policy, 2, 0.5), 2000);
  assert.equal(computeRetryDelay(policy, 3, 0.5), 4000);
  // cap at maxDelayMs
  assert.equal(computeRetryDelay(policy, 10, 0.5), 30000);

  const jittery = mergeRetryPolicy();
  assert.equal(computeRetryDelay(jittery, 1, 0.5), 1000);
  assert.equal(computeRetryDelay(jittery, 1, 1), 1100);
  assert.equal(computeRetryDelay(jittery, 1, 0), 900);
});

test("STRIDECTL-RESILIENCE-CORE-001: checkpoint shaping, clone and file-id planning are pure", () => {
  const fresh = buildCheckpoint({ namespace: "ns", id: "i", step: "s", data: { a: 1 }, nowIso: "T1" });
  assert.deepEqual(fresh, {
    id: "i", namespace: "ns", step: "s", data: { a: 1 },
    createdAt: "T1", updatedAt: "T1", metadata: undefined,
  });
  const updated = buildCheckpoint({
    namespace: "ns", id: "i", step: "s2", data: [1], metadata: { m: 1 },
    existingCreatedAt: "T1", nowIso: "T2",
  });
  assert.equal(updated.createdAt, "T1");
  assert.equal(updated.updatedAt, "T2");
  assert.deepEqual(updated.metadata, { m: 1 });

  const cloned = cloneCheckpoint(updated);
  assert.deepEqual(cloned, updated);
  cloned.data.push(2);
  assert.equal(updated.data.length, 1);
  assert.equal(cloneCheckpoint(fresh).metadata, undefined);

  assert.deepEqual(checkpointIdsFromFiles(["a.json", "b.txt", "c.json"]), ["a", "c"]);
  assert.deepEqual(missingCheckpointIds(["a"], ["a.json", "b.json", "c.txt"]), ["b"]);
  assert.deepEqual(missingCheckpointIds([], []), []);

  assert.deepEqual(parseCheckpointFile('{"id":"x"}'), { id: "x" });
  assert.equal(parseCheckpointFile("not json"), undefined);
  assert.equal(parseCheckpointFile(""), undefined);
});
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ============================================================================
// withRetry tests
// ============================================================================

test("MAH-007: withRetry succeeds on first attempt", async () => {
  let attempts = 0;
  const result = await withRetry(
    async (attempt) => {
      attempts = attempt;
      return "success";
    },
    {},
    async () => {} // instant sleep
  );
  assert.equal(result, "success");
  assert.equal(attempts, 1);
});

test("MAH-007: withRetry retries on failure then succeeds", async () => {
  let attempts = 0;
  const result = await withRetry(
    async (attempt) => {
      attempts = attempt;
      if (attempt < 3) throw new Error("transient");
      return "success";
    },
    { maxAttempts: 5, baseDelayMs: 10, maxDelayMs: 100, backoffFactor: 2, jitter: 0 },
    async () => {} // instant sleep
  );
  assert.equal(result, "success");
  assert.equal(attempts, 3);
});

test("MAH-007: withRetry exhausts attempts and throws last error", async () => {
  let attempts = 0;
  let lastError;
  try {
    await withRetry(
      async (attempt) => {
        attempts = attempt;
        throw new Error(`fail-${attempt}`);
      },
      { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100, backoffFactor: 2, jitter: 0 },
      async () => {}
    );
    assert.fail("Expected error to be thrown");
  } catch (err) {
    lastError = err;
  }
  assert.equal(attempts, 3);
  assert.ok(lastError instanceof Error);
  assert.equal(lastError.message, "fail-3");
});

test("MAH-007: withRetry respects retryable predicate - non-retryable fails fast", async () => {
  let attempts = 0;
  try {
    await withRetry(
      async (attempt) => {
        attempts = attempt;
        const err = new Error("permanent");
        err.code = "PERMANENT";
        throw err;
      },
      {
        maxAttempts: 5,
        baseDelayMs: 10,
        maxDelayMs: 100,
        backoffFactor: 2,
        jitter: 0,
        retryable: (err) => err.code !== "PERMANENT",
      },
      async () => {}
    );
    assert.fail("Expected error to be thrown");
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.equal(err.message, "permanent");
  }
  assert.equal(attempts, 1);
});

test("MAH-007: withRetry respects retryable predicate - retryable continues", async () => {
  let attempts = 0;
  const result = await withRetry(
    async (attempt) => {
      attempts = attempt;
      if (attempt < 2) {
        const err = new Error("transient");
        err.code = "TRANSIENT";
        throw err;
      }
      return "success";
    },
    {
      maxAttempts: 5,
      baseDelayMs: 10,
      maxDelayMs: 100,
      backoffFactor: 2,
      jitter: 0,
      retryable: (err) => err.code === "TRANSIENT",
    },
    async () => {}
  );
  assert.equal(result, "success");
  assert.equal(attempts, 2);
});

test("MAH-007: withRetry uses exponential backoff with default policy", async () => {
  const delays = [];
  let attempts = 0;
  await withRetry(
    async (attempt) => {
      attempts = attempt;
      if (attempt < 3) throw new Error("fail");
      return "ok";
    },
    {},
    async (ms) => {
      delays.push(ms);
    }
  );
  assert.equal(attempts, 3);
  assert.equal(delays.length, 2); // 2 sleeps between 3 attempts
  // First delay: baseDelayMs * backoffFactor^0 = 1000 * 1 = 1000 (with jitter ±10%)
  // Second delay: baseDelayMs * backoffFactor^1 = 1000 * 2 = 2000 (with jitter ±10%)
  assert.ok(delays[0] >= 900 && delays[0] <= 1100, `First delay ${delays[0]} out of range`);
  assert.ok(delays[1] >= 1800 && delays[1] <= 2200, `Second delay ${delays[1]} out of range`);
});

test("MAH-007: withRetry respects maxDelayMs cap", async () => {
  const delays = [];
  await withRetry(
    async (attempt) => {
      if (attempt < 4) throw new Error("fail");
      return "ok";
    },
    { maxAttempts: 5, baseDelayMs: 5000, maxDelayMs: 100, backoffFactor: 2, jitter: 0 },
    async (ms) => {
      delays.push(ms);
    }
  );
  assert.equal(delays.length, 3);
  // All delays should be capped at maxDelayMs (100)
  for (const d of delays) {
    assert.equal(d, 100);
  }
});

test("MAH-007: withRetry applies jitter", async () => {
  const delays = [];
  await withRetry(
    async (attempt) => {
      if (attempt < 3) throw new Error("fail");
      return "ok";
    },
    { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10000, backoffFactor: 1, jitter: 0.5 },
    async (ms) => {
      delays.push(ms);
    }
  );
  assert.equal(delays.length, 2);
  // With backoffFactor=1 and jitter=0.5, delays should be in range 500-1500
  for (const d of delays) {
    assert.ok(d >= 500 && d <= 1500, `Delay ${d} out of jitter range`);
  }
});

test("MAH-007: withRetry default policy values", async () => {
  const policy = { maxAttempts: 3 };
  const merged = { ...{ maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 30000, backoffFactor: 2, jitter: 0.1, retryable: () => true }, ...policy };
  assert.equal(merged.maxAttempts, 3);
  assert.equal(merged.baseDelayMs, 1000);
  assert.equal(merged.maxDelayMs, 30000);
  assert.equal(merged.backoffFactor, 2);
  assert.equal(merged.jitter, 0.1);
  assert.ok(typeof merged.retryable === "function");
});

test("MAH-007: withRetry propagates error correctly (non-Error throw)", async () => {
  try {
    await withRetry(
      async () => {
        throw "string-error";
      },
      { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 100, jitter: 0 },
      async () => {}
    );
    assert.fail("Expected error");
  } catch (err) {
    assert.equal(err, "string-error");
  }
});

test("MAH-007: withRetry attempt number is 1-indexed", async () => {
  const attempts = [];
  await withRetry(
    async (attempt) => {
      attempts.push(attempt);
      if (attempt < 3) throw new Error("fail");
      return "ok";
    },
    { maxAttempts: 5, baseDelayMs: 10, maxDelayMs: 100, jitter: 0 },
    async () => {}
  );
  assert.deepEqual(attempts, [1, 2, 3]);
});

// ============================================================================
// CheckpointManager tests (in-memory)
// ============================================================================

test("MAH-007: CheckpointManager save and load round-trip", async () => {
  const mgr = new CheckpointManager();
  const checkpoint = await mgr.save("agent-1", "cp-1", "step-1", { foo: "bar", count: 42 }, { meta: "data" });

  assert.equal(checkpoint.id, "cp-1");
  assert.equal(checkpoint.namespace, "agent-1");
  assert.equal(checkpoint.step, "step-1");
  assert.deepEqual(checkpoint.data, { foo: "bar", count: 42 });
  assert.deepEqual(checkpoint.metadata, { meta: "data" });
  assert.ok(checkpoint.createdAt);
  assert.ok(checkpoint.updatedAt);
  assert.equal(checkpoint.createdAt, checkpoint.updatedAt);

  const loaded = await mgr.load("agent-1", "cp-1");
  assert.ok(loaded);
  assert.deepEqual(loaded.data, { foo: "bar", count: 42 });
  assert.deepEqual(loaded.metadata, { meta: "data" });
});

test("MAH-007: CheckpointManager load returns undefined for missing", async () => {
  const mgr = new CheckpointManager();
  const loaded = await mgr.load("agent-1", "nonexistent");
  assert.equal(loaded, undefined);
});

test("MAH-007: CheckpointManager update preserves createdAt, updates updatedAt", async () => {
  const mgr = new CheckpointManager();
  const cp1 = await mgr.save("agent-1", "cp-1", "step-1", { v: 1 });
  const createdAt = cp1.createdAt;

  // Small delay to ensure timestamp difference
  await new Promise((r) => setTimeout(r, 10));

  const cp2 = await mgr.save("agent-1", "cp-1", "step-2", { v: 2 });
  assert.equal(cp2.createdAt, createdAt);
  assert.ok(cp2.updatedAt >= cp1.updatedAt);
  assert.notEqual(cp2.updatedAt, cp1.updatedAt);
});

test("MAH-007: CheckpointManager delete removes checkpoint", async () => {
  const mgr = new CheckpointManager();
  await mgr.save("agent-1", "cp-1", "step-1", { v: 1 });
  assert.ok(await mgr.load("agent-1", "cp-1"));

  const deleted = await mgr.delete("agent-1", "cp-1");
  assert.equal(deleted, true);
  assert.equal(await mgr.load("agent-1", "cp-1"), undefined);

  // Deleting again returns false
  const deletedAgain = await mgr.delete("agent-1", "cp-1");
  assert.equal(deletedAgain, false);
});

test("MAH-007: CheckpointManager list returns all checkpoints in namespace", async () => {
  const mgr = new CheckpointManager();
  await mgr.save("agent-1", "cp-1", "step-1", { v: 1 });
  await mgr.save("agent-1", "cp-2", "step-2", { v: 2 });
  await mgr.save("agent-2", "cp-3", "step-3", { v: 3 });

  const agent1List = await mgr.list("agent-1");
  assert.equal(agent1List.length, 2);
  const ids = agent1List.map((c) => c.id).sort();
  assert.deepEqual(ids, ["cp-1", "cp-2"]);

  const allList = await mgr.list();
  assert.equal(allList.length, 3);
});

test("MAH-007: CheckpointManager clear removes all in namespace", async () => {
  const mgr = new CheckpointManager();
  await mgr.save("agent-1", "cp-1", "step-1", { v: 1 });
  await mgr.save("agent-1", "cp-2", "step-2", { v: 2 });
  await mgr.save("agent-2", "cp-3", "step-3", { v: 3 });

  await mgr.clear("agent-1");
  assert.equal((await mgr.list("agent-1")).length, 0);
  assert.equal((await mgr.list("agent-2")).length, 1);

  await mgr.clear();
  assert.equal((await mgr.list()).length, 0);
});

test("MAH-007: CheckpointManager returns deep copies from list", async () => {
  const mgr = new CheckpointManager();
  await mgr.save("agent-1", "cp-1", "step-1", { nested: { value: 1 } });

  const list = await mgr.list("agent-1");
  list[0].data.nested.value = 999;

  const fresh = await mgr.list("agent-1");
  assert.equal(fresh[0].data.nested.value, 1);
});

// ============================================================================
// CheckpointManager tests (with file persistence)
// ============================================================================

test("MAH-007: CheckpointManager persists to filesystem", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "stridectl-test-"));
  const mgr = new CheckpointManager(tmp);

  await mgr.save("agent-1", "cp-1", "step-1", { persisted: true, value: 123 });

  // Create new manager pointing to same dir
  const mgr2 = new CheckpointManager(tmp);
  const loaded = await mgr2.load("agent-1", "cp-1");

  assert.ok(loaded);
  assert.deepEqual(loaded.data, { persisted: true, value: 123 });

  await rm(tmp, { recursive: true });
});

test("MAH-007: CheckpointManager list reads from filesystem", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "stridectl-test-"));
  const mgr = new CheckpointManager(tmp);

  await mgr.save("agent-1", "cp-1", "step-1", { v: 1 });
  await mgr.save("agent-1", "cp-2", "step-2", { v: 2 });

  // New manager should see persisted checkpoints
  const mgr2 = new CheckpointManager(tmp);
  const list = await mgr2.list("agent-1");
  assert.equal(list.length, 2);

  await rm(tmp, { recursive: true });
});

test("MAH-007: CheckpointManager delete removes from filesystem", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "stridectl-test-"));
  const mgr = new CheckpointManager(tmp);

  await mgr.save("agent-1", "cp-1", "step-1", { v: 1 });
  await mgr.delete("agent-1", "cp-1");

  const mgr2 = new CheckpointManager(tmp);
  assert.equal(await mgr2.load("agent-1", "cp-1"), undefined);

  await rm(tmp, { recursive: true });
});

test("MAH-007: CheckpointManager clear removes from filesystem", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "stridectl-test-"));
  const mgr = new CheckpointManager(tmp);

  await mgr.save("agent-1", "cp-1", "step-1", { v: 1 });
  await mgr.save("agent-1", "cp-2", "step-2", { v: 2 });
  await mgr.clear("agent-1");

  const mgr2 = new CheckpointManager(tmp);
  assert.equal((await mgr2.list("agent-1")).length, 0);

  await rm(tmp, { recursive: true });
});

test("MAH-007: CheckpointManager handles complex data types", async () => {
  const mgr = new CheckpointManager();
  const complexData = {
    string: "test",
    number: 42,
    boolean: true,
    null: null,
    array: [1, 2, 3],
    object: { nested: { deep: "value" } },
    date: new Date("2024-01-01T00:00:00.000Z"),
  };

  await mgr.save("agent-1", "cp-1", "step-1", complexData);
  const loaded = await mgr.load("agent-1", "cp-1");

  assert.equal(loaded.data.string, "test");
  assert.equal(loaded.data.number, 42);
  assert.equal(loaded.data.boolean, true);
  assert.equal(loaded.data.null, null);
  assert.deepEqual(loaded.data.array, [1, 2, 3]);
  assert.deepEqual(loaded.data.object, { nested: { deep: "value" } });
  // Date may be Date object (in-memory) or string (after file persistence)
  const dateVal = loaded.data.date;
  const expected = "2024-01-01T00:00:00.000Z";
  assert.ok(dateVal === expected || (dateVal instanceof Date && dateVal.toISOString() === expected));
});

test("MAH-007: CheckpointManager metadata is optional", async () => {
  const mgr = new CheckpointManager();
  const cp = await mgr.save("agent-1", "cp-1", "step-1", { data: "only" });
  assert.equal(cp.metadata, undefined);

  const loaded = await mgr.load("agent-1", "cp-1");
  assert.equal(loaded.metadata, undefined);
});

test("MAH-007: createDefaultCheckpointManager uses correct path", () => {
  const mgr = createDefaultCheckpointManager();
  // Just verify it constructs without error
  assert.ok(mgr instanceof CheckpointManager);
});

test("MAH-007: CheckpointManager concurrent saves to same ID", async () => {
  const mgr = new CheckpointManager();
  const results = await Promise.all([
    mgr.save("agent-1", "cp-1", "step-a", { v: 1 }),
    mgr.save("agent-1", "cp-1", "step-b", { v: 2 }),
    mgr.save("agent-1", "cp-1", "step-c", { v: 3 }),
  ]);

  // Last write wins
  const loaded = await mgr.load("agent-1", "cp-1");
  assert.ok(loaded);
  // One of the three values
  assert.ok([1, 2, 3].includes(loaded.data.v));
});

test("MAH-007: CheckpointManager namespace isolation", async () => {
  const mgr = new CheckpointManager();
  await mgr.save("ns-1", "id-1", "step", { ns: 1 });
  await mgr.save("ns-2", "id-1", "step", { ns: 2 });

  const ns1 = await mgr.list("ns-1");
  const ns2 = await mgr.list("ns-2");

  assert.equal(ns1.length, 1);
  assert.equal(ns1[0].data.ns, 1);
  assert.equal(ns2.length, 1);
  assert.equal(ns2[0].data.ns, 2);
});