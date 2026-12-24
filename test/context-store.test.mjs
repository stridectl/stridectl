import test from "node:test";
import assert from "node:assert/strict";
import { ContextStore } from "../src/runtime/context.ts";
import {
  assembleSessionContext,
  buildCreatedContext,
  buildInitialSessionRecord,
  contextEntryExpiry,
  contextMatchesProject,
  contextMetaKey,
  deriveProjectId,
  evaluateContextEntry,
  projectStatusFromRecord,
  resolveContextProjectId,
  visibleContextEntries,
} from "../src/runtime/context-core.ts";

test("STRIDECTL-CONTEXT-CORE-001: project/status/meta decisions are pure", () => {
  assert.equal(deriveProjectId("/some/workspace"), "/some/workspace");
  assert.equal(deriveProjectId("  spaced  "), "spaced");
  assert.equal(deriveProjectId(""), "default");
  assert.equal(deriveProjectId("   "), "default");
  assert.equal(resolveContextProjectId("stored", "/ws"), "stored");
  assert.equal(resolveContextProjectId(null, "/ws"), "/ws");

  const rec = { status: "running" };
  assert.equal(projectStatusFromRecord(rec, "2026-01-01T00:00:00.000Z"), "expired");
  assert.equal(projectStatusFromRecord(rec, null), "active");
  assert.equal(projectStatusFromRecord({ status: "completed" }, null), "idle");

  assert.equal(contextMetaKey("ses1", "projectId"), "ctx:ses1:projectId");
  assert.equal(contextMetaKey("ses1", "expiresAt"), "ctx:ses1:expiresAt");
});

test("STRIDECTL-CONTEXT-CORE-001: record/context shaping is pure", () => {
  const telemetry = { inputTokens: 1, outputTokens: 2, costUsd: 0.5 };
  const record = buildInitialSessionRecord({
    sessionId: "s1", backendId: "opencode", workspace: "/ws", pid: 4242, nowIso: "T0",
  });
  assert.equal(record.status, "running");
  assert.equal(record.startedAt, "T0");
  assert.equal(record.endedAt, null);
  assert.deepEqual(record.telemetry, { inputTokens: 0, outputTokens: 0, costUsd: 0 });

  const created = buildCreatedContext({
    sessionId: "s1", projectId: "/ws", workspace: "/ws", backendId: "opencode",
    nowIso: "T0", telemetry,
  });
  assert.equal(created.status, "active");
  assert.equal(created.conversationId, "s1");
  assert.equal(created.expiresAt, null);
  assert.equal(created.eventCount, 0);

  const assembled = assembleSessionContext({
    rec: { ...record, telemetry },
    conversationId: null,
    conversationUpdatedAt: null,
    storedProjectId: null,
    lastActivityAt: "TA",
    expiresAt: null,
    status: "reconstructed",
    eventCount: 7,
  });
  assert.equal(assembled.projectId, "/ws");
  assert.equal(assembled.updatedAt, "TA");
  assert.equal(assembled.eventCount, 7);
  assert.equal(assembled.status, "reconstructed");
  assert.equal(
    assembleSessionContext({
      rec: record, conversationId: "c1", conversationUpdatedAt: "TC",
      storedProjectId: "proj", lastActivityAt: "TA", expiresAt: "TE",
      status: "active", eventCount: 3,
    }).updatedAt,
    "TC"
  );
  assert.equal(contextMatchesProject(created), true);
  assert.equal(contextMatchesProject(created, "/ws"), true);
  assert.equal(contextMatchesProject(created, "other"), false);
});

test("STRIDECTL-CONTEXT-CORE-001: TTL expiry decisions are pure", () => {
  assert.equal(contextEntryExpiry(1000, 500), 1500);
  assert.equal(contextEntryExpiry(1000, 0), null);
  assert.equal(contextEntryExpiry(1000, -5), null);
  assert.equal(contextEntryExpiry(1000, undefined), null);
  assert.equal(contextEntryExpiry(1000, "500"), null);

  assert.deepEqual(evaluateContextEntry({ value: 1, expiresAt: null }, 1000), { present: true, expired: false });
  assert.deepEqual(evaluateContextEntry({ value: 1, expiresAt: 1000 }, 1000), { present: false, expired: true });
  assert.deepEqual(evaluateContextEntry({ value: 1, expiresAt: 1001 }, 1000), { present: true, expired: false });

  const { snapshot, evictKeys } = visibleContextEntries(
    new Map([
      ["a", { value: 1, expiresAt: null }],
      ["b", { value: 2, expiresAt: 500 }],
      ["c", { value: 3, expiresAt: 5000 }],
    ]).entries(),
    1000
  );
  assert.deepEqual(snapshot, { a: 1, c: 3 });
  assert.deepEqual(evictKeys, ["b"]);
});

test("MAH-003: put/get/delete round-trip", () => {
  const store = new ContextStore();

  store.put("key1", "value1");
  store.put("key2", 42);
  store.put("key3", { nested: { object: true } });
  store.put("key4", [1, 2, 3]);

  assert.equal(store.get("key1"), "value1");
  assert.equal(store.get("key2"), 42);
  assert.deepEqual(store.get("key3"), { nested: { object: true } });
  assert.deepEqual(store.get("key4"), [1, 2, 3]);

  // Delete existing key
  assert.equal(store.delete("key2"), true);
  assert.equal(store.get("key2"), undefined);

  // Delete non-existent key returns false
  assert.equal(store.delete("non-existent"), false);
});

test("MAH-003: TTL expiry with injected clock", () => {
  let currentTime = 1000;
  const clock = () => currentTime;

  const store = new ContextStore({ now: clock });

  // Put with 100ms TTL
  store.put("ttl-key", "ttl-value", 100);

  // Immediately available
  assert.equal(store.get("ttl-key"), "ttl-value");

  // Advance time by 50ms (still valid)
  currentTime = 1050;
  assert.equal(store.get("ttl-key"), "ttl-value");

  // Advance time by 60ms more (now expired at 1110 > 1100)
  currentTime = 1110;
  assert.equal(store.get("ttl-key"), undefined);

  // Key should be evicted
  assert.equal(store.has("ttl-key"), false);
});

test("MAH-003: TTL expiry respects exact boundary", () => {
  let currentTime = 1000;
  const clock = () => currentTime;

  const store = new ContextStore({ now: clock });

  store.put("boundary-key", "boundary-value", 100);

  // At exactly expiry time (1000 + 100 = 1100), should be expired
  currentTime = 1100;
  assert.equal(store.get("boundary-key"), undefined);
  assert.equal(store.has("boundary-key"), false);
});

test("MAH-003: no TTL means permanent storage", () => {
  let currentTime = 1000;
  const clock = () => currentTime;

  const store = new ContextStore({ now: clock });

  store.put("permanent-key", "permanent-value");

  // Advance time significantly
  currentTime = 1000000;

  assert.equal(store.get("permanent-key"), "permanent-value");
  assert.equal(store.has("permanent-key"), true);
});

test("MAH-003: snapshot returns only non-expired keys", () => {
  let currentTime = 1000;
  const clock = () => currentTime;

  const store = new ContextStore({ now: clock });

  store.put("valid-key", "valid-value");
  store.put("expired-key", "expired-value", 50);
  store.put("another-valid", 123);

  // Advance past expiry of expired-key
  currentTime = 1100;

  const snap = store.snapshot();

  assert.deepEqual(snap, {
    "valid-key": "valid-value",
    "another-valid": 123,
  });

  // Expired key should be evicted from store
  assert.equal(store.has("expired-key"), false);
});

test("MAH-003: invalid key throws error", () => {
  const store = new ContextStore();

  // Empty string
  assert.throws(
    () => store.put("", "value"),
    /invalid_key/,
  );

  // Whitespace only
  assert.throws(
    () => store.put("   ", "value"),
    /invalid_key/,
  );

  // Non-string key (number coerced to string in JS, but we validate type)
  assert.throws(
    // @ts-expect-error testing invalid input
    () => store.put(null, "value"),
    /invalid_key/,
  );

  assert.throws(
    // @ts-expect-error testing invalid input
    () => store.put(undefined, "value"),
    /invalid_key/,
  );

  // Store should remain empty after failed puts
  assert.equal(store.size, 0);
});

test("MAH-003: clear removes all entries", () => {
  const store = new ContextStore();

  store.put("key1", "value1");
  store.put("key2", "value2");
  store.put("key3", "value3", 1000);

  assert.equal(store.size, 3);

  store.clear();

  assert.equal(store.size, 0);
  assert.equal(store.get("key1"), undefined);
  assert.equal(store.get("key2"), undefined);
  assert.equal(store.get("key3"), undefined);
  assert.deepEqual(store.snapshot(), {});
});

test("MAH-003: has returns false for expired keys and evicts them", () => {
  let currentTime = 1000;
  const clock = () => currentTime;

  const store = new ContextStore({ now: clock });

  store.put("has-test", "value", 50);

  currentTime = 1100;

  // has() should return false and evict
  assert.equal(store.has("has-test"), false);
  assert.equal(store.size, 0);
});

test("MAH-003: get with generic type inference works", () => {
  const store = new ContextStore();

  store.put("typed-string", "hello");
  store.put("typed-number", 42);
  store.put("typed-object", { a: 1 });

  // TypeScript would infer these types; in JS we just verify values
  const str = store.get("typed-string");
  const num = store.get("typed-number");
  const obj = store.get("typed-object");

  assert.equal(str, "hello");
  assert.equal(num, 42);
  assert.deepEqual(obj, { a: 1 });

  // Non-existent returns undefined
  assert.equal(store.get("missing"), undefined);
});

test("MAH-003: multiple stores are independent", () => {
  const store1 = new ContextStore();
  const store2 = new ContextStore();

  store1.put("key", "store1-value");
  store2.put("key", "store2-value");

  assert.equal(store1.get("key"), "store1-value");
  assert.equal(store2.get("key"), "store2-value");

  store1.clear();

  assert.equal(store1.get("key"), undefined);
  assert.equal(store2.get("key"), "store2-value");
});