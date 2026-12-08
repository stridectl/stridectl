import test from "node:test";
import assert from "node:assert/strict";
import { ContextStore } from "../src/runtime/context.ts";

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