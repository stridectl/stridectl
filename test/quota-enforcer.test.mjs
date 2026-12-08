import test from "node:test";
import assert from "node:assert/strict";
import { QuotaEnforcer } from "../src/runtime/quotas.ts";

test("MAH-009: setLimits and getLimits round-trip", () => {
  const enforcer = new QuotaEnforcer();

  enforcer.setLimits("agent-1", {
    maxTokens: 1000,
    maxCostUsd: 5.0,
    maxRequestsPerMinute: 60,
    maxConcurrent: 3,
  });

  const limits = enforcer.getLimits("agent-1");
  assert.deepEqual(limits, {
    maxTokens: 1000,
    maxCostUsd: 5.0,
    maxRequestsPerMinute: 60,
    maxConcurrent: 3,
  });

  // Unknown agent returns undefined
  assert.equal(enforcer.getLimits("unknown"), undefined);
});

test("MAH-009: reserve succeeds within token limit", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 1000 });

  const reservation = enforcer.reserve("agent-1", { tokens: 100 });

  assert.equal(reservation.agentId, "agent-1");
  assert.equal(reservation.tokens, 100);
  assert.equal(reservation.costUsd, 0);
  assert.equal(reservation.active, true);
  assert.ok(reservation.id.length > 0);
  assert.ok(Number.isInteger(reservation.createdAt));

  const usage = enforcer.getUsage("agent-1");
  assert.equal(usage.reservedTokens, 100);
  assert.equal(usage.tokens, 0);
  assert.equal(usage.activeReservations, 1);
});

test("MAH-009: reserve throws QuotaError when token limit exceeded", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 100 });

  enforcer.reserve("agent-1", { tokens: 60 });

  assert.throws(
    () => enforcer.reserve("agent-1", { tokens: 50 }),
    (err) => {
      assert.ok(err instanceof Error);
      const qe = err;
      assert.equal(qe.code, "quota_exceeded");
      assert.equal(qe.dimension, "tokens");
      assert.equal(qe.agentId, "agent-1");
      assert.equal(qe.limit, 100);
      assert.equal(qe.current, 60);
      assert.equal(qe.requested, 50);
      assert.ok(qe.message.includes("quota_exceeded:tokens"));
      return true;
    }
  );
});

test("MAH-009: reserve succeeds within cost limit", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxCostUsd: 10.0 });

  const reservation = enforcer.reserve("agent-1", { costUsd: 2.5 });

  assert.equal(reservation.costUsd, 2.5);
  assert.equal(reservation.tokens, 0);

  const usage = enforcer.getUsage("agent-1");
  assert.equal(usage.reservedCostUsd, 2.5);
  assert.equal(usage.costUsd, 0);
});

test("MAH-009: reserve throws QuotaError when cost limit exceeded", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxCostUsd: 5.0 });

  enforcer.reserve("agent-1", { costUsd: 3.0 });

  assert.throws(
    () => enforcer.reserve("agent-1", { costUsd: 3.0 }),
    (err) => {
      const qe = err;
      assert.equal(qe.code, "quota_exceeded");
      assert.equal(qe.dimension, "cost");
      assert.equal(qe.limit, 5.0);
      assert.equal(qe.current, 3.0);
      assert.equal(qe.requested, 3.0);
      return true;
    }
  );
});

test("MAH-009: reserve succeeds within RPM limit using injectable clock", () => {
  let now = 1000000;
  const clock = () => now;
  const enforcer = new QuotaEnforcer({ nowFn: clock });
  enforcer.setLimits("agent-1", { maxRequestsPerMinute: 5 });

  // Make 5 requests at the same timestamp
  for (let i = 0; i < 5; i++) {
    const reservation = enforcer.reserve("agent-1", { requests: 1 });
    assert.equal(reservation.active, true);
  }

  const usage = enforcer.getUsage("agent-1");
  assert.equal(usage.requestsLastMinute, 5);
  assert.equal(usage.activeReservations, 5);
});

test("MAH-009: reserve throws QuotaError when RPM limit exceeded", () => {
  let now = 1000000;
  const clock = () => now;
  const enforcer = new QuotaEnforcer({ nowFn: clock });
  enforcer.setLimits("agent-1", { maxRequestsPerMinute: 3 });

  enforcer.reserve("agent-1", { requests: 1 });
  enforcer.reserve("agent-1", { requests: 1 });
  enforcer.reserve("agent-1", { requests: 1 });

  assert.throws(
    () => enforcer.reserve("agent-1", { requests: 1 }),
    (err) => {
      const qe = err;
      assert.equal(qe.code, "quota_exceeded");
      assert.equal(qe.dimension, "rpm");
      assert.equal(qe.limit, 3);
      assert.equal(qe.current, 3);
      assert.equal(qe.requested, 1);
      return true;
    }
  );
});

test("MAH-009: RPM sliding window expires old requests with injectable clock", () => {
  let now = 1000000;
  const clock = () => now;
  const enforcer = new QuotaEnforcer({ nowFn: clock });
  enforcer.setLimits("agent-1", { maxRequestsPerMinute: 2 });

  // First request
  enforcer.reserve("agent-1", { requests: 1 });
  assert.equal(enforcer.getUsage("agent-1").requestsLastMinute, 1);

  // Advance time by 30 seconds (still within window)
  now += 30 * 1000;
  enforcer.reserve("agent-1", { requests: 1 });
  assert.equal(enforcer.getUsage("agent-1").requestsLastMinute, 2);

  // Advance time by another 40 seconds (70 total, first request expired)
  now += 40 * 1000;
  assert.equal(enforcer.getUsage("agent-1").requestsLastMinute, 1);

  // Should be able to reserve again
  enforcer.reserve("agent-1", { requests: 1 });
  assert.equal(enforcer.getUsage("agent-1").requestsLastMinute, 2);
});

test("MAH-009: reserve succeeds within concurrency limit", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxConcurrent: 2 });

  const r1 = enforcer.reserve("agent-1", { tokens: 10 });
  const r2 = enforcer.reserve("agent-1", { tokens: 20 });

  assert.equal(r1.active, true);
  assert.equal(r2.active, true);
  assert.equal(enforcer.getUsage("agent-1").activeReservations, 2);
});

test("MAH-009: reserve throws QuotaError when concurrency limit exceeded", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxConcurrent: 2 });

  enforcer.reserve("agent-1", { tokens: 10 });
  enforcer.reserve("agent-1", { tokens: 20 });

  assert.throws(
    () => enforcer.reserve("agent-1", { tokens: 30 }),
    (err) => {
      const qe = err;
      assert.equal(qe.code, "quota_exceeded");
      assert.equal(qe.dimension, "concurrency");
      assert.equal(qe.limit, 2);
      assert.equal(qe.current, 2);
      assert.equal(qe.requested, 1);
      return true;
    }
  );
});

test("MAH-009: consume finalizes reservation and updates consumed totals", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 1000, maxCostUsd: 10.0 });

  const reservation = enforcer.reserve("agent-1", { tokens: 100, costUsd: 1.0 });

  enforcer.consume(reservation.id, { tokens: 90, costUsd: 0.9 });

  const usage = enforcer.getUsage("agent-1");
  assert.equal(usage.tokens, 90);
  assert.equal(usage.costUsd, 0.9);
  assert.equal(usage.reservedTokens, 0);
  assert.equal(usage.reservedCostUsd, 0);
  assert.equal(usage.activeReservations, 0);
});

test("MAH-009: consume defaults to reserved amounts when actuals not provided", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 1000 });

  const reservation = enforcer.reserve("agent-1", { tokens: 100 });

  enforcer.consume(reservation.id);

  const usage = enforcer.getUsage("agent-1");
  assert.equal(usage.tokens, 100);
  assert.equal(usage.reservedTokens, 0);
});

test("MAH-009: consume throws when reservation not found", () => {
  const enforcer = new QuotaEnforcer();

  assert.throws(
    () => enforcer.consume("nonexistent-id"),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("reservation_not_found"));
      return true;
    }
  );
});

test("MAH-009: consume throws when reservation already consumed", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 1000 });

  const reservation = enforcer.reserve("agent-1", { tokens: 100 });
  enforcer.consume(reservation.id);

  assert.throws(
    () => enforcer.consume(reservation.id),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("reservation_not_active"));
      return true;
    }
  );
});

test("MAH-009: release cancels reservation and refunds reserved amounts", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 1000, maxCostUsd: 10.0, maxConcurrent: 2 });

  const reservation = enforcer.reserve("agent-1", { tokens: 100, costUsd: 1.0 });

  enforcer.release(reservation.id);

  const usage = enforcer.getUsage("agent-1");
  assert.equal(usage.reservedTokens, 0);
  assert.equal(usage.reservedCostUsd, 0);
  assert.equal(usage.activeReservations, 0);
  assert.equal(usage.tokens, 0);
  assert.equal(usage.costUsd, 0);
});

test("MAH-009: release throws when reservation not found", () => {
  const enforcer = new QuotaEnforcer();

  assert.throws(
    () => enforcer.release("nonexistent-id"),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("reservation_not_found"));
      return true;
    }
  );
});

test("MAH-009: release throws when reservation already released", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 1000 });

  const reservation = enforcer.reserve("agent-1", { tokens: 100 });
  enforcer.release(reservation.id);

  assert.throws(
    () => enforcer.release(reservation.id),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("reservation_not_active"));
      return true;
    }
  );
});

test("MAH-009: getUsage returns zero for unknown agent", () => {
  const enforcer = new QuotaEnforcer();

  const usage = enforcer.getUsage("unknown-agent");

  assert.deepEqual(usage, {
    tokens: 0,
    costUsd: 0,
    requestsLastMinute: 0,
    activeReservations: 0,
    reservedTokens: 0,
    reservedCostUsd: 0,
  });
});

test("MAH-009: reset clears specific agent state", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 1000 });
  enforcer.setLimits("agent-2", { maxTokens: 1000 });

  enforcer.reserve("agent-1", { tokens: 100 });
  enforcer.reserve("agent-2", { tokens: 200 });

  enforcer.reset("agent-1");

  assert.deepEqual(enforcer.getUsage("agent-1"), {
    tokens: 0,
    costUsd: 0,
    requestsLastMinute: 0,
    activeReservations: 0,
    reservedTokens: 0,
    reservedCostUsd: 0,
  });

  assert.equal(enforcer.getUsage("agent-2").reservedTokens, 200);
});

test("MAH-009: reset with no argument clears all agent state", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 1000 });
  enforcer.setLimits("agent-2", { maxTokens: 1000 });

  enforcer.reserve("agent-1", { tokens: 100 });
  enforcer.reserve("agent-2", { tokens: 200 });

  enforcer.reset();

  assert.deepEqual(enforcer.getUsage("agent-1"), {
    tokens: 0,
    costUsd: 0,
    requestsLastMinute: 0,
    activeReservations: 0,
    reservedTokens: 0,
    reservedCostUsd: 0,
  });
  assert.deepEqual(enforcer.getUsage("agent-2"), {
    tokens: 0,
    costUsd: 0,
    requestsLastMinute: 0,
    activeReservations: 0,
    reservedTokens: 0,
    reservedCostUsd: 0,
  });
});

test("MAH-009: multiple agents tracked independently", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-a", { maxTokens: 100 });
  enforcer.setLimits("agent-b", { maxTokens: 200 });

  enforcer.reserve("agent-a", { tokens: 50 });
  enforcer.reserve("agent-b", { tokens: 150 });

  assert.equal(enforcer.getUsage("agent-a").reservedTokens, 50);
  assert.equal(enforcer.getUsage("agent-b").reservedTokens, 150);

  // agent-a should hit limit
  assert.throws(() => enforcer.reserve("agent-a", { tokens: 60 }));
  // agent-b should still have room
  enforcer.reserve("agent-b", { tokens: 40 });
});

test("MAH-009: reserve with requests > 1 counts multiple against RPM", () => {
  let now = 1000000;
  const clock = () => now;
  const enforcer = new QuotaEnforcer({ nowFn: clock });
  enforcer.setLimits("agent-1", { maxRequestsPerMinute: 5 });

  // Reserve 3 requests at once
  const reservation = enforcer.reserve("agent-1", { requests: 3 });
  assert.equal(reservation.active, true);

  assert.equal(enforcer.getUsage("agent-1").requestsLastMinute, 3);

  // Reserve 2 more
  enforcer.reserve("agent-1", { requests: 2 });
  assert.equal(enforcer.getUsage("agent-1").requestsLastMinute, 5);

  // Next should fail
  assert.throws(() => enforcer.reserve("agent-1", { requests: 1 }));
});

test("MAH-009: consume releases concurrency slot", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxConcurrent: 1 });

  const reservation = enforcer.reserve("agent-1", { tokens: 10 });
  assert.equal(enforcer.getUsage("agent-1").activeReservations, 1);

  // Should not be able to reserve another while first is active
  assert.throws(() => enforcer.reserve("agent-1", { tokens: 10 }));

  enforcer.consume(reservation.id);

  // Now should be able to reserve again
  const reservation2 = enforcer.reserve("agent-1", { tokens: 10 });
  assert.equal(reservation2.active, true);
  assert.equal(enforcer.getUsage("agent-1").activeReservations, 1);
});

test("MAH-009: release releases concurrency slot", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxConcurrent: 1 });

  const reservation = enforcer.reserve("agent-1", { tokens: 10 });
  assert.equal(enforcer.getUsage("agent-1").activeReservations, 1);

  enforcer.release(reservation.id);

  // Now should be able to reserve again
  const reservation2 = enforcer.reserve("agent-1", { tokens: 10 });
  assert.equal(reservation2.active, true);
  assert.equal(enforcer.getUsage("agent-1").activeReservations, 1);
});

test("MAH-009: injectable clock used for RPM but not for reservation createdAt", () => {
  let now = 1000000;
  const clock = () => now;
  const enforcer = new QuotaEnforcer({ nowFn: clock });

  const reservation = enforcer.reserve("agent-1", { tokens: 10 });
  assert.equal(reservation.createdAt, now);

  now += 1000;
  const reservation2 = enforcer.reserve("agent-1", { tokens: 10 });
  assert.equal(reservation2.createdAt, now);
});

test("MAH-009: QuotaError has all required properties", () => {
  const enforcer = new QuotaEnforcer();
  enforcer.setLimits("agent-1", { maxTokens: 100 });
  enforcer.reserve("agent-1", { tokens: 60 });

  let caughtError;
  try {
    enforcer.reserve("agent-1", { tokens: 50 });
  } catch (err) {
    caughtError = err;
  }

  assert.ok(caughtError instanceof Error);
  assert.equal(caughtError.code, "quota_exceeded");
  assert.equal(caughtError.agentId, "agent-1");
  assert.equal(caughtError.dimension, "tokens");
  assert.equal(caughtError.limit, 100);
  assert.equal(caughtError.current, 60);
  assert.equal(caughtError.requested, 50);
  assert.ok(typeof caughtError.message === "string");
  assert.ok(caughtError.message.includes("quota_exceeded"));
});