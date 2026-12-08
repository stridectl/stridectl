import test from "node:test";
import assert from "node:assert/strict";
import { EventBus, BusTimeoutError, InvalidTopicError } from "../src/runtime/bus.ts";

test("MAH-002: pub/sub delivers to multiple subscribers on exact topic", () => {
  const bus = new EventBus();
  const received = [];

  const unsubscribe1 = bus.subscribe("agent.a1.task", (payload) => {
    received.push({ sub: 1, payload });
  });

  const unsubscribe2 = bus.subscribe("agent.a1.task", (payload) => {
    received.push({ sub: 2, payload });
  });

  bus.publish("agent.a1.task", { action: "run", data: 42 });

  assert.equal(received.length, 2);
  assert.deepEqual(received[0], { sub: 1, payload: { action: "run", data: 42 } });
  assert.deepEqual(received[1], { sub: 2, payload: { action: "run", data: 42 } });

  // Unsubscribe one and verify only the other receives
  unsubscribe1();
  received.length = 0;
  bus.publish("agent.a1.task", { action: "run", data: 43 });

  assert.equal(received.length, 1);
  assert.deepEqual(received[0], { sub: 2, payload: { action: "run", data: 43 } });

  unsubscribe2();
});

test("MAH-002: unsubscribe removes subscription cleanly", () => {
  const bus = new EventBus();
  const received = [];

  const unsubscribe = bus.subscribe("test.topic", (payload) => {
    received.push(payload);
  });

  bus.publish("test.topic", "first");
  assert.equal(received.length, 1);

  unsubscribe();

  bus.publish("test.topic", "second");
  assert.equal(received.length, 1); // Still 1, no new delivery

  // Unsubscribing again is idempotent
  unsubscribe();
  bus.publish("test.topic", "third");
  assert.equal(received.length, 1);
});

test("MAH-002: wildcard topic matching with 'agent.a1.*'", () => {
  const bus = new EventBus();
  const received = [];

  // Exact subscription
  bus.subscribe("agent.a1.exact", (payload, meta) => {
    received.push({ pattern: "exact", topic: meta?.topic, payload });
  });

  // Wildcard subscription
  bus.subscribe("agent.a1.*", (payload, meta) => {
    received.push({ pattern: "wildcard", topic: meta?.topic, payload });
  });

  // Another wildcard
  bus.subscribe("agent.*", (payload, meta) => {
    received.push({ pattern: "agent-star", topic: meta?.topic, payload });
  });

  // Publish to exact match
  bus.publish("agent.a1.exact", { msg: "exact" });
  // Publish to wildcard match
  bus.publish("agent.a1.task", { msg: "task" });
  bus.publish("agent.a1.other", { msg: "other" });
  // Publish to broader wildcard
  bus.publish("agent.b2.task", { msg: "b2" });
  // Non-matching
  bus.publish("fleet.broadcast", { msg: "fleet" });

  // Total: exact(3) + task(2) + other(2) + b2(1) + fleet(0) = 8
  assert.equal(received.length, 8);

  // Verify exact match received by exact, wildcard, and agent.*
  const exactMatches = received.filter((r) => r.topic === "agent.a1.exact");
  assert.equal(exactMatches.length, 3);
  assert.ok(exactMatches.some((r) => r.pattern === "exact"));
  assert.ok(exactMatches.some((r) => r.pattern === "wildcard"));
  assert.ok(exactMatches.some((r) => r.pattern === "agent-star"));

  // Verify agent.a1.task received by wildcard and agent.*
  const taskMatches = received.filter((r) => r.topic === "agent.a1.task");
  assert.equal(taskMatches.length, 2);
  assert.ok(taskMatches.some((r) => r.pattern === "wildcard"));
  assert.ok(taskMatches.some((r) => r.pattern === "agent-star"));

  // Verify agent.a1.other received by wildcard and agent.*
  const otherMatches = received.filter((r) => r.topic === "agent.a1.other");
  assert.equal(otherMatches.length, 2);
  assert.ok(otherMatches.some((r) => r.pattern === "wildcard"));
  assert.ok(otherMatches.some((r) => r.pattern === "agent-star"));

  // Verify agent.b2.task received only by agent.*
  const b2Matches = received.filter((r) => r.topic === "agent.b2.task");
  assert.equal(b2Matches.length, 1);
  assert.equal(b2Matches[0].pattern, "agent-star");

  // Verify fleet.broadcast received by none
  const fleetMatches = received.filter((r) => r.topic === "fleet.broadcast");
  assert.equal(fleetMatches.length, 0);
});

test("MAH-002: wildcard topic matching with 'fleet.*'", () => {
  const bus = new EventBus();
  const received = [];

  bus.subscribe("fleet.*", (payload, meta) => {
    received.push({ topic: meta?.topic, payload });
  });

  bus.publish("fleet.broadcast", { type: "broadcast" });
  bus.publish("fleet.command", { type: "command" });
  bus.publish("fleet.status.update", { type: "status" });
  bus.publish("other.topic", { type: "other" });

  assert.equal(received.length, 3);
  assert.deepEqual(received.map((r) => r.topic).sort(), [
    "fleet.broadcast",
    "fleet.command",
    "fleet.status.update",
  ]);
});

test("MAH-002: requestReply resolves with reply payload", async () => {
  const bus = new EventBus();
  let requestReceived = null;

  // Subscriber that replies
  bus.subscribe("agent.a1.request", (payload, meta) => {
    requestReceived = payload;
    if (meta?.replyTo) {
      bus.reply(meta.replyTo, { status: "ok", result: 123 });
    }
  });

  const response = await bus.requestReply("agent.a1.request", { cmd: "compute" }, 5000);

  assert.deepEqual(response, { status: "ok", result: 123 });
  assert.deepEqual(requestReceived, { cmd: "compute" });
});

test("MAH-002: requestReply rejects with BusTimeoutError on timeout", async () => {
  const bus = new EventBus();

  // No subscriber to reply
  await assert.rejects(
    bus.requestReply("agent.a1.noreply", { cmd: "compute" }, 100),
    (err) => {
      assert.ok(err instanceof BusTimeoutError);
      assert.equal(err.topic, "agent.a1.noreply");
      assert.equal(err.timeoutMs, 100);
      return true;
    }
  );
});

test("MAH-002: requestReply cleans up reply listener on resolve", async () => {
  const bus = new EventBus();

  bus.subscribe("agent.a1.cleanup", (payload, meta) => {
    if (meta?.replyTo) {
      bus.reply(meta.replyTo, { done: true });
    }
  });

  await bus.requestReply("agent.a1.cleanup", { x: 1 }, 5000);

  // Pending request should be cleaned up
  assert.equal(bus.pendingRequestCount, 0);
});

test("MAH-002: requestReply cleans up reply listener on reject (timeout)", async () => {
  const bus = new EventBus();

  // No reply - will timeout
  await assert.rejects(bus.requestReply("agent.a1.timeout", { x: 1 }, 50), BusTimeoutError);

  // Pending request should be cleaned up
  assert.equal(bus.pendingRequestCount, 0);
});

test("MAH-002: reply to unknown/expired replyTo is silently ignored", () => {
  const bus = new EventBus();

  // Should not throw
  bus.reply("__reply.unknown123", { ignored: true });
  bus.reply("__reply.expired456", { ignored: true });

  assert.equal(bus.pendingRequestCount, 0);
});

test("MAH-002: subscription receives metadata with topic and replyTo", async () => {
  const bus = new EventBus();
  let capturedMeta = null;

  bus.subscribe("agent.a1.meta", (payload, meta) => {
    capturedMeta = meta || null;
    if (meta?.replyTo) {
      bus.reply(meta.replyTo, { ack: true });
    }
  });

  await bus.requestReply("agent.a1.meta", { data: "test" }, 5000);

  assert.ok(capturedMeta !== null);
  assert.equal(capturedMeta?.topic, "agent.a1.meta");
  assert.ok(capturedMeta?.replyTo?.startsWith("__reply.req_"));
});

test("MAH-002: invalid topic throws InvalidTopicError", () => {
  const bus = new EventBus();

  assert.throws(() => bus.publish("", "payload"), InvalidTopicError);
  assert.throws(() => bus.publish("   ", "payload"), InvalidTopicError);
  assert.throws(() => bus.subscribe("", () => {}), InvalidTopicError);
  assert.throws(() => bus.subscribe("   ", () => {}), InvalidTopicError);
  assert.throws(() => bus.reply("", "payload"), InvalidTopicError);
});

test("MAH-002: invalid topic in requestReply rejects InvalidTopicError", async () => {
  const bus = new EventBus();

  await assert.rejects(bus.requestReply("", "payload"), InvalidTopicError);
  await assert.rejects(bus.requestReply("   ", "payload"), InvalidTopicError);
});

test("MAH-002: invalid wildcard pattern throws InvalidTopicError", () => {
  const bus = new EventBus();

  // Wildcard in middle not allowed
  assert.throws(() => bus.subscribe("agent.*.task", () => {}), InvalidTopicError);
  // Just '.*' not allowed
  assert.throws(() => bus.subscribe(".*", () => {}), InvalidTopicError);
  // Multiple wildcards not allowed
  assert.throws(() => bus.subscribe("agent.*.*", () => {}), InvalidTopicError);
});

test("MAH-002: invalid handler throws InvalidTopicError", () => {
  const bus = new EventBus();

  assert.throws(() => bus.subscribe("valid.topic", "not-a-function"), InvalidTopicError);
  assert.throws(() => bus.subscribe("valid.topic", null), InvalidTopicError);
});

test("MAH-002: invalid timeout rejects with InvalidTopicError", async () => {
  const bus = new EventBus();

  await assert.rejects(bus.requestReply("topic", "payload", 0), InvalidTopicError);
  await assert.rejects(bus.requestReply("topic", "payload", -100), InvalidTopicError);
});

test("MAH-002: clear removes all subscriptions and pending requests", async () => {
  const bus = new EventBus();

  bus.subscribe("topic1", () => {});
  bus.subscribe("topic2", () => {});
  assert.equal(bus.subscriptionCount, 2);

  // Start a request that will timeout
  const timeoutPromise = bus.requestReply("topic3", {}, 10000).catch(() => {});

  assert.equal(bus.pendingRequestCount, 1);

  bus.clear();

  assert.equal(bus.subscriptionCount, 0);
  assert.equal(bus.pendingRequestCount, 0);

  // The pending request should have been cleaned up (timeout cleared)
  await timeoutPromise; // Should not hang
});

test("MAH-002: defaultBus singleton exists and works", async () => {
  // Just verify the export exists and is an EventBus instance
  const busModule = await import("../src/runtime/bus.ts");
  const defaultBus = busModule.defaultBus;
  assert.ok(defaultBus instanceof EventBus);

  const received = [];
  const unsub = defaultBus.subscribe("default.test", (p) => received.push(p));
  defaultBus.publish("default.test", { hello: "world" });
  assert.deepEqual(received, [{ hello: "world" }]);
  unsub();
  defaultBus.clear(); // Clean up for other tests
});