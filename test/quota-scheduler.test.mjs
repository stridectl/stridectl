import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const execFileAsync = promisify(execFile);

async function runTs(script, env = {}) {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      maxBuffer: 1024 * 1024,
    }
  );
  return stdout.trim();
}

const PRELUDE = `
import assert from "node:assert/strict";
import {
  DEFAULT_FREE_POOL_REGISTRY,
  evaluateResourceGate,
  resolveNextResetAt,
  planQuotaFanout,
  recordPoolOutcome,
} from "./src/runtime/quota-scheduler.ts";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const OK_TEL = { freeMemoryMb: 8192, loadAvg1m: 0.5, cpuCount: 4, platform: "linux" };
const wl = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ id: \`w-\${i + 1}\`, readOnly: true, ...extra }));
const POLICY_EVIDENCE = {
  source: "provider_documentation",
  reference: "offline scheduler fixture / quota policy",
  verified_at: "2026-11-29T00:00:00.000Z",
};
const qPolicy = (pool, overrides = {}) => ({
  schema_version: 1,
  pool_id: pool,
  quotaWindow: {
    kind: "rolling",
    period: { value: 1, unit: "days" },
    scope: "test-project",
    evidence: { ...POLICY_EVIDENCE },
  },
  hardLimit: {
    kind: "finite",
    value: 100,
    unit: "requests",
    dimension: "requests-per-day",
    scope: "test-project",
    evidence: { ...POLICY_EVIDENCE },
  },
  reservePolicy: { kind: "none", evidence: { ...POLICY_EVIDENCE } },
  observationMaxAge: {
    value: 15,
    unit: "minutes",
    evidence: { ...POLICY_EVIDENCE },
  },
  unknownQuotaPolicy: "fail_closed",
  resetSource: {
    kind: "provider_timestamp",
    provider: "TestProvider",
    field: "reset_at",
    evidence: { ...POLICY_EVIDENCE },
  },
  ...overrides,
});
const qObs = (pool, remaining = 50, overrides = {}) => ({
  pool_id: pool,
  quota_dimension: "requests-per-day",
  source: "provider",
  observed_at: new Date(NOW).toISOString(),
  remaining: { value: remaining, unit: "requests", scope: "test-project" },
  limit: { value: 100, unit: "requests", scope: "test-project" },
  reset_at: new Date(NOW + 60 * 60 * 1000).toISOString(),
  reset_source: { provider: "TestProvider", field: "reset_at" },
  quality: "valid",
  ...overrides,
});
`;

test("1. Gate caps fan-out deterministically", async () => {
  await runTs(`${PRELUDE}
    const policies = Array.from({ length: 20 }, (_, i) => ({
      pool: \`p-\${i}\`, executor: "opencode", cadence: "rate_limit_only",
      billingGuard: false, limitKnown: false
    }));
    const plan = planQuotaFanout(wl(5), { policies, hostTelemetry: OK_TEL, nowMs: NOW, resourceLimits: { maxConcurrentProcesses: 2 } });
    assert.equal(plan.assignments.length, 2);
    assert.equal(plan.assignments[0].pool, "p-0");
    assert.equal(plan.assignments[1].pool, "p-1");
    assert.equal(plan.escalation, "none");
  `);
});

test("2. Gate low memory defers all workloads", async () => {
  await runTs(`${PRELUDE}
    const plan = planQuotaFanout(wl(2), { hostTelemetry: { ...OK_TEL, freeMemoryMb: 512 }, nowMs: NOW });
    assert.equal(plan.assignments.length, 0);
    assert.equal(plan.gate.allowed, false);
    assert.equal(plan.gate.reason, "resource_gate_low_memory");
    assert.equal(plan.deferred[0].reason, "resource_gate_low_memory");
  `);
});

test("3. Windows zero loadavg admitted with load_unavailable note", async () => {
  await runTs(`${PRELUDE}
    const gate = evaluateResourceGate({ freeMemoryMb: 4096, loadAvg1m: 0, cpuCount: 4, platform: "win32" }, 0);
    assert.equal(gate.allowed, true);
    assert.ok(gate.notes.includes("load_unavailable"));
  `);
});

test("4. Reset timing is evidence, not an allocation priority", async () => {
  await runTs(`${PRELUDE}
    const resetIn1h = new Date(NOW + 60 * 60 * 1000).toISOString();
    const plan = planQuotaFanout(wl(1), {
      hostTelemetry: OK_TEL,
      nowMs: NOW,
      observations: {
        "opencode-console-google": {
          pool: "opencode-console-google", remainingPct: 90, resetAt: resetIn1h,
          cooldownUntil: null, callsIn5hWindow: 0, observedAt: new Date(NOW).toISOString(), source: "provider"
        }
      }
    });
    assert.equal(plan.assignments[0].pool, "nvidia-opencode");
    assert.equal(plan.assignments[0].verdict, "rate_limit_only");
  `);
});

test("5. Exhausted pool excluded with nextEligibleAt = reset", async () => {
  await runTs(`${PRELUDE}
    const resetIn6h = new Date(NOW + 6 * 60 * 60 * 1000).toISOString();
    const plan = planQuotaFanout(wl(1), {
      policies: [DEFAULT_FREE_POOL_REGISTRY.find((p) => p.pool === "opencode-console-google")],
      hostTelemetry: OK_TEL,
      nowMs: NOW,
      observations: {
        "opencode-console-google": {
          pool: "opencode-console-google", remainingPct: 0, resetAt: resetIn6h,
          cooldownUntil: null, callsIn5hWindow: 100, observedAt: new Date(NOW).toISOString(), source: "provider"
        }
      }
    });
    assert.equal(plan.assignments.length, 0);
    assert.equal(plan.decisions[0].admitted, false);
    assert.equal(plan.decisions[0].evidence.nextEligibleAt, resetIn6h);
  `);
});

test("6. Observed call count does not block a pool with provider quota remaining", async () => {
  await runTs(`${PRELUDE}
    const policies = [{ pool: "capped", executor: "opencode", cadence: "5h", billingGuard: false, limitKnown: true }];
    const plan = planQuotaFanout(wl(1), {
      policies, hostTelemetry: OK_TEL, nowMs: NOW,
      observations: { capped: { pool: "capped", remainingPct: 50, resetAt: null, cooldownUntil: null, callsIn5hWindow: 1, oldestCallAtMs: NOW - 1000, observedAt: new Date(NOW).toISOString(), source: "ledger" } }
    });
    assert.equal(plan.assignments.length, 1);
    assert.equal(plan.decisions[0].admitted, true);
  `);
});

test("7. Repeated calls do not throttle an available pool", async () => {
  await runTs(PRELUDE + "\n" +
    'const policies = [{ pool: "uncapped", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false }];\n' +
    'const plan = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW, observations: { uncapped: { pool: "uncapped", remainingPct: 80, resetAt: null, cooldownUntil: null, callsIn5hWindow: 100, oldestCallAtMs: NOW - 60000, observedAt: new Date(NOW).toISOString(), source: "provider" } } });\n' +
    'assert.equal(plan.assignments.length, 1);\nassert.equal(plan.assignments[0].suggestedDelayMs, 0);');
});

test("8. Monthly-labelled pool joins whenever provider quota remains", async () => {
  await runTs(PRELUDE + "\n" +
    'const policies = [DEFAULT_FREE_POOL_REGISTRY.find((p) => p.pool === "opencode-opencode")];\n' +
    'const plan = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW, observations: { "opencode-opencode": { pool: "opencode-opencode", remainingPct: 3, resetAt: null, cooldownUntil: null, callsIn5hWindow: 0, observedAt: new Date(NOW).toISOString(), source: "provider" } } });\n' +
    'assert.equal(plan.assignments.length, 1);\nassert.equal(plan.assignments[0].pool, "opencode-opencode");\nassert.equal(plan.decisions[0].admitted, true);\nassert.ok(plan.decisions[0].evidence.resetAt);');
});

test("9. Reset timezone derives next America/Los_Angeles midnight for gemini-api", async () => {
  await runTs(`${PRELUDE}
    const reset = resolveNextResetAt("daily", NOW, "America/Los_Angeles");
    assert.ok(reset && reset.endsWith("T08:00:00.000Z"), \`expected LA midnight in PST (08:00Z), got \${reset}\`);
  `);
});

test("10. billingGuard excludes flagged pool by default and includes with allowGuardedPools", async () => {
  await runTs(`${PRELUDE}
    const policies = [{ pool: "guarded", executor: "opencode", cadence: "rate_limit_only", billingGuard: true, limitKnown: false }];
    const p1 = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW });
    assert.equal(p1.assignments.length, 0);
    assert.ok(p1.decisions[0].reasons.includes("billing_guard_excluded"));
    const p2 = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW, billingGuard: { enabled: true, allowGuardedPools: true } });
    assert.equal(p2.assignments.length, 1);
  `);
});

test("11. Weekly/monthly cadence labels do not restrict pool allocation", async () => {
  await runTs(PRELUDE + "\n" +
    'const policies = [{ pool: "weekly", executor: "vibe", cadence: "weekly", billingGuard: false, limitKnown: true }, { pool: "monthly", executor: "vibe", cadence: "monthly", billingGuard: false, limitKnown: true }];\n' +
    'const observations = { weekly: { pool: "weekly", remainingPct: 12, resetAt: new Date(NOW + 7 * 86400000).toISOString(), cooldownUntil: null, callsIn5hWindow: 0, observedAt: new Date(NOW).toISOString(), source: "provider" }, monthly: { pool: "monthly", remainingPct: 3, resetAt: new Date(NOW + 30 * 86400000).toISOString(), cooldownUntil: null, callsIn5hWindow: 0, observedAt: new Date(NOW).toISOString(), source: "provider" } };\n' +
    'const plan = planQuotaFanout(wl(2), { policies, observations, hostTelemetry: OK_TEL, nowMs: NOW });\n' +
    'assert.deepEqual(plan.assignments.map((a) => a.pool), ["weekly", "monthly"]);\nassert.equal(plan.escalation, "none");');
});

test("12. Fail-closed fallback: guarded pool never substituted when free pools exhausted", async () => {
  await runTs(`${PRELUDE}
    const policies = [
      { pool: "free1", executor: "opencode", cadence: "daily", billingGuard: false, limitKnown: true },
      { pool: "guarded1", executor: "opencode", cadence: "rate_limit_only", billingGuard: true, limitKnown: false }
    ];
    const plan = planQuotaFanout(wl(1), {
      policies, hostTelemetry: OK_TEL, nowMs: NOW,
      observations: { free1: { pool: "free1", remainingPct: 0, resetAt: new Date(NOW + 3600_000).toISOString(), cooldownUntil: null, callsIn5hWindow: 10, observedAt: new Date(NOW).toISOString(), source: "provider" } }
    });
    assert.equal(plan.assignments.length, 0);
    assert.equal(plan.escalation, "none");
  `);
});

test("13. Read-only default blocks mutating workloads unless allowMutating=true", async () => {
  await runTs(`${PRELUDE}
    const plan = planQuotaFanout([{ id: "m-1", readOnly: false }], { hostTelemetry: OK_TEL, nowMs: NOW });
    assert.equal(plan.assignments.length, 0);
    assert.equal(plan.deferred[0].reason, "mutating_workload_blocked");
  `);
});

test("14. Executor regression: missing executor excluded as executor_unavailable", async () => {
  await runTs(`${PRELUDE}
    const plan = planQuotaFanout(wl(1), { hostTelemetry: OK_TEL, nowMs: NOW, availableExecutors: ["opencode"] });
    const vibe = plan.decisions.find((d) => d.pool === "mistral-vibe");
    assert.equal(vibe.admitted, false);
    assert.ok(vibe.reasons.includes("executor_unavailable"));
    assert.equal(plan.assignments.length, 1);
    assert.equal(plan.assignments[0].executor, "opencode");
  `);
});

test("15. Determinism: identical inputs + nowMs produce deep-equal plans and 13 free pools", async () => {
  await runTs(`${PRELUDE}
    assert.equal(DEFAULT_FREE_POOL_REGISTRY.length, 13);
    assert.ok(DEFAULT_FREE_POOL_REGISTRY.every((p) => p.billingGuard === false));
    const a = planQuotaFanout(wl(3), { hostTelemetry: OK_TEL, nowMs: NOW });
    const b = planQuotaFanout(wl(3), { hostTelemetry: OK_TEL, nowMs: NOW });
    assert.deepEqual(a, b);
    const cd = recordPoolOutcome({ pool: "p", consecutiveFailures: 0, cooldownUntil: null, callsIn5hWindow: 0, oldestCallAtMs: null }, { status: "failed", errorCode: "429" }, NOW);
    assert.equal(cd.callsIn5hWindow, 1);
    assert.ok(cd.cooldownUntil);
  `);
});

test("16. Invalid resource gate config throws RangeError", async () => {
  await runTs(`${PRELUDE}
    assert.throws(() => evaluateResourceGate(OK_TEL, 0, { maxConcurrentProcesses: 0 }), RangeError);
  `);
});

test("17. Storage compatibility: optional QuotaRecord fields round-trip & integrity stays valid", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "stridectl-quota-store-"));
  try {
    await runTs(`
      import assert from "node:assert/strict";
      import { ConversationStore } from "./src/runtime/storage.ts";
      const store = new ConversationStore(${JSON.stringify(tempHome)});
      await store.init();
      await store.setQuotaRecord("opencode-console-google", {
        key: "opencode-console-google", used: 10, limit: 100, resetAt: "2026-12-01T00:00:00.000Z", unit: "requests",
        remainingPct: 90, callsIn5hWindow: 2, quotaWindow: "day", source: "provider"
      });
      const list = await store.listQuotaRecords();
      assert.equal(list.length, 1);
      assert.equal(list[0].remainingPct, 90);
      const integrity = await store.checkIntegrity();
      assert.equal(integrity.valid, true);
      assert.equal(await store.deleteQuotaRecord("opencode-console-google"), true);
      assert.equal((await store.listQuotaRecords()).length, 0);
    `, { HOME: tempHome, USERPROFILE: tempHome });
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});


test("18. Round-robin rotates after lastPool and preserves one-pool availability", async () => {
  await runTs(PRELUDE + "\n" +
    'const policies = ["p1", "p2", "p3"].map((pool) => ({ pool, executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false }));\n' +
    'const first = planQuotaFanout(wl(3), { policies, hostTelemetry: OK_TEL, nowMs: NOW, maxParallel: 3 });\n' +
    'assert.deepEqual(first.assignments.map((a) => a.pool), ["p1", "p2", "p3"]);\nassert.equal(first.lastPool, "p3");\n' +
    'const next = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW, lastPool: first.lastPool });\nassert.equal(next.assignments[0].pool, "p1");\n' +
    'const single = planQuotaFanout(wl(1), { policies: [policies[0]], hostTelemetry: OK_TEL, nowMs: NOW, lastPool: "p1" });\nassert.equal(single.assignments[0].pool, "p1");');
});

test("19. Exhausted pool carries its provider reset timestamp and rejoins after reset", async () => {
  await runTs(PRELUDE + "\n" +
    'const policies = [{ pool: "p1", executor: "opencode", cadence: "weekly", billingGuard: false, limitKnown: true }, { pool: "p2", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false }];\n' +
    'const resetAt = new Date(NOW + 3600000).toISOString();\n' +
    'const unavailable = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW, lastPool: "p2", observations: { p1: { pool: "p1", remainingPct: 0, resetAt, cooldownUntil: null, callsIn5hWindow: 0, observedAt: new Date(NOW).toISOString(), source: "provider" } } });\n' +
    'assert.equal(unavailable.assignments[0].pool, "p2");\nassert.equal(unavailable.decisions.find((d) => d.pool === "p1").evidence.nextEligibleAt, resetAt);\n' +
    'const recovered = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW + 3600001, lastPool: "p2", observations: { p1: { pool: "p1", remainingPct: 100, resetAt, cooldownUntil: null, callsIn5hWindow: 0, observedAt: new Date(NOW + 3600001).toISOString(), source: "provider" } } });\n' +
    'assert.equal(recovered.assignments[0].pool, "p1");');
});


test("20. Strict v1 eligibility is evaluated before rotation; an ineligible lastPool is skipped", async () => {
  await runTs(`${PRELUDE}
    const policies = ["p1", "p2", "p3", "p4"].map((pool) => ({
      pool, executor: "opencode", cadence: "rate_limit_only",
      billingGuard: false, limitKnown: true,
    }));
    const quotaPolicies = Object.fromEntries(policies.map((entry) => [entry.pool, qPolicy(entry.pool)]));
    const quotaObservations = {
      p1: qObs("p1", 70),
      p2: qObs("p2", 0),
      p3: qObs("p3", 40),
      // p4 intentionally has no observation and must fail closed.
    };
    const plan = planQuotaFanout(wl(1), {
      policies, quotaPolicies, quotaObservations,
      hostTelemetry: OK_TEL, nowMs: NOW, lastPool: "p2",
    });
    assert.equal(plan.assignments.length, 1);
    assert.equal(plan.assignments[0].pool, "p3");
    assert.deepEqual(plan.decisions.find((d) => d.pool === "p2").reasons, ["quota_exhausted"]);
    assert.deepEqual(plan.decisions.find((d) => d.pool === "p4").reasons, ["quota_observation_missing"]);
    assert.deepEqual(plan.decisions.map((d) => d.pool), ["p1", "p2", "p3", "p4"]);
    assert.equal(plan.lastPool, "p3");
  `);
});

test("21. Strict v1 mode fails closed for missing policies and missing, stale, invalid, or unknown observations", async () => {
  await runTs(`${PRELUDE}
    const policies = ["missing-policy", "missing-observation", "stale", "invalid"].map((pool) => ({
      pool, executor: "opencode", cadence: "rate_limit_only",
      billingGuard: false, limitKnown: true,
    }));
    const quotaPolicies = {
      "missing-observation": qPolicy("missing-observation"),
      stale: qPolicy("stale"),
      invalid: qPolicy("invalid"),
      // no policy for missing-policy
    };
    const quotaObservations = {
      stale: qObs("stale", 50, {
        observed_at: new Date(NOW - 16 * 60 * 1000).toISOString(),
      }),
      invalid: qObs("invalid", 50, { quality: "ambiguous" }),
    };
    const plan = planQuotaFanout(wl(4), {
      policies, quotaPolicies, quotaObservations,
      hostTelemetry: OK_TEL, nowMs: NOW, maxParallel: 4,
    });
    assert.equal(plan.assignments.length, 0);
    assert.deepEqual(plan.decisions.map((d) => d.reasons[0]), [
      "quota_policy_missing",
      "quota_observation_missing",
      "quota_observation_stale",
      "quota_observation_ambiguous",
    ]);
  `);
});

test("22. Capability filtering is applied within the eligible round-robin sequence", async () => {
  await runTs(`${PRELUDE}
    const policies = [
      { pool: "p1", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true, capabilities: ["basic"] },
      { pool: "p2", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true, capabilities: ["gpu"] },
      { pool: "p3", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true, capabilities: ["gpu", "fast"] },
    ];
    const quotaPolicies = Object.fromEntries(policies.map((entry) => [entry.pool, qPolicy(entry.pool)]));
    const quotaObservations = Object.fromEntries(policies.map((entry) => [entry.pool, qObs(entry.pool)]));
    const plan = planQuotaFanout([
      { id: "gpu-job", readOnly: true, requiredCapabilities: ["gpu"] },
      { id: "basic-job", readOnly: true, requiredCapabilities: ["basic"] },
    ], {
      policies, quotaPolicies, quotaObservations,
      hostTelemetry: OK_TEL, nowMs: NOW, maxParallel: 2, lastPool: "p1",
    });
    assert.deepEqual(plan.assignments.map((entry) => entry.pool), ["p2", "p1"]);
    assert.equal(plan.lastPool, "p1");
  `);
});

test("23. Per-pool concurrency limits remain respected while the cursor rotates", async () => {
  await runTs(`${PRELUDE}
    const policies = [
      { pool: "p1", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true, maxConcurrency: 1 },
      { pool: "p2", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true, maxConcurrency: 2 },
      { pool: "p3", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true, maxConcurrency: 2 },
    ];
    const quotaPolicies = Object.fromEntries(policies.map((entry) => [entry.pool, qPolicy(entry.pool)]));
    const quotaObservations = Object.fromEntries(policies.map((entry) => [entry.pool, qObs(entry.pool)]));
    const plan = planQuotaFanout(wl(5), {
      policies, quotaPolicies, quotaObservations,
      hostTelemetry: OK_TEL, nowMs: NOW, maxParallel: 5, lastPool: "p3",
      resourceLimits: { maxConcurrentProcesses: 5 },
    });
    assert.deepEqual(plan.assignments.map((entry) => entry.pool), ["p1", "p2", "p3", "p2", "p3"]);
    assert.equal(plan.assignments.filter((entry) => entry.pool === "p1").length, 1);
    assert.equal(plan.assignments.filter((entry) => entry.pool === "p2").length, 2);
    assert.equal(plan.assignments.filter((entry) => entry.pool === "p3").length, 2);
  `);
});


test("24. Strict v1 mode applies billing, executor, and cooldown gates before rotation", async () => {
  await runTs(`${PRELUDE}
    const policies = [
      { pool: "guarded", executor: "opencode", cadence: "rate_limit_only", billingGuard: true, limitKnown: true },
      { pool: "unavailable", executor: "vibe", cadence: "rate_limit_only", billingGuard: false, limitKnown: true },
      { pool: "cooldown", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true },
      { pool: "eligible", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true },
    ];
    const quotaPolicies = Object.fromEntries(policies.map((entry) => [entry.pool, qPolicy(entry.pool)]));
    const quotaObservations = Object.fromEntries(policies.map((entry) => [entry.pool, qObs(entry.pool)]));
    const plan = planQuotaFanout(wl(1), {
      policies, quotaPolicies, quotaObservations,
      cooldownStates: {
        cooldown: new Date(NOW + 5 * 60 * 1000).toISOString(),
      },
      // Strict mode must not invoke the legacy observation callback.
      observationSource: {
        getObservation() { throw new Error("legacy observation source must not run in strict v1 mode"); },
      },
      availableExecutors: ["opencode"],
      hostTelemetry: OK_TEL, nowMs: NOW, lastPool: "guarded",
    });
    assert.equal(plan.assignments[0].pool, "eligible");
    assert.deepEqual(plan.decisions.find((d) => d.pool === "guarded").reasons, ["billing_guard_excluded"]);
    assert.deepEqual(plan.decisions.find((d) => d.pool === "unavailable").reasons, ["executor_unavailable"]);
    assert.deepEqual(plan.decisions.find((d) => d.pool === "cooldown").reasons, ["pool_cooldown"]);
  `);
});


test("25. Invalid global and per-pool concurrency values fail closed", async () => {
  await runTs(`${PRELUDE}
    const policies = [
      { pool: "p1", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false, maxConcurrency: 1 },
      { pool: "p2", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false, maxConcurrency: 2 },
    ];
    for (const options of [
      { maxParallel: Number.NaN },
      { maxParallel: Number.POSITIVE_INFINITY },
      { maxParallel: -1 },
      { maxConcurrencyPerPool: Number.NaN },
      { maxConcurrencyPerPool: 0 },
      { activeLeases: Number.NaN },
      { policies: [{ ...policies[0], maxConcurrency: Number.NaN }] },
      { policies: [{ ...policies[0], maxConcurrency: 0 }] },
    ]) {
      const plan = planQuotaFanout(wl(5), {
        policies, hostTelemetry: OK_TEL, nowMs: NOW, maxParallel: 5,
        resourceLimits: { maxConcurrentProcesses: 5 }, ...options,
      });
      assert.equal(plan.assignments.length, 0);
      assert.equal(plan.gate.allowed, false);
      assert.equal(plan.gate.reason, "scheduler_configuration_invalid");
      assert.ok((plan.configurationErrors ?? []).length > 0);
      assert.ok(plan.deferred.every((entry) => entry.reason === "scheduler_configuration_invalid"));
    }
  `);
});

test("26. Duplicate pool IDs and conflicting concurrency entries fail closed", async () => {
  await runTs(`${PRELUDE}
    const policies = [
      { pool: "p1", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false, maxConcurrency: 1 },
      { pool: "p1", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false, maxConcurrency: 5 },
      { pool: "p2", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false, maxConcurrency: 1 },
    ];
    const plan = planQuotaFanout(wl(5), {
      policies, hostTelemetry: OK_TEL, nowMs: NOW,
      resourceLimits: { maxConcurrentProcesses: 5 },
    });
    assert.equal(plan.assignments.length, 0);
    assert.ok(plan.configurationErrors.includes("duplicate_registry_pool_id:p1"));
    assert.equal(plan.gate.reason, "scheduler_configuration_invalid");
  `);
});

test("27. Malformed v1 maps, null registries, and malformed cooldown state fail closed", async () => {
  await runTs(`${PRELUDE}
    const policies = [{ pool: "p1", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: true }];
    const validMap = { p1: qPolicy("p1") };
    const validObservations = { p1: qObs("p1") };
    const cases = [
      { quotaPolicies: null },
      { quotaPolicies: [] },
      { quotaPolicies: validMap, quotaObservations: null },
      { quotaPolicies: validMap, quotaObservations: [] },
      { quotaPolicies: validMap, quotaObservations: validObservations, cooldownStates: null },
      { quotaPolicies: validMap, quotaObservations: validObservations, cooldownStates: { p1: "not-a-timestamp" } },
      { policies: null },
    ];
    for (const extra of cases) {
      const plan = planQuotaFanout(wl(1), {
        policies, quotaPolicies: validMap, quotaObservations: validObservations,
        hostTelemetry: OK_TEL, nowMs: NOW, ...extra,
      });
      assert.equal(plan.assignments.length, 0);
      assert.equal(plan.gate.reason, "scheduler_configuration_invalid");
      assert.ok((plan.configurationErrors ?? []).length > 0);
    }
  `);
});

test("28. Unknown and removed lastPool values deterministically restart at first eligible pool", async () => {
  await runTs(`${PRELUDE}
    const policies = ["p1", "p2", "p3"].map((pool) => ({
      pool, executor: "opencode", cadence: "rate_limit_only",
      billingGuard: false, limitKnown: false,
    }));
    const first = planQuotaFanout(wl(1), {
      policies, hostTelemetry: OK_TEL, nowMs: NOW, lastPool: "unknown-pool",
    });
    const removed = planQuotaFanout(wl(1), {
      policies, hostTelemetry: OK_TEL, nowMs: NOW, lastPool: "removed-from-registry",
    });
    assert.equal(first.assignments[0].pool, "p1");
    assert.equal(removed.assignments[0].pool, "p1");
  `);
});

test("29. Registry safety fields are required and malformed billingGuard never becomes unguarded", async () => {
  await runTs(`${PRELUDE}
    const base = {
      pool: "guarded", executor: "opencode", cadence: "rate_limit_only",
      billingGuard: true, limitKnown: true,
    };
    const quotaPolicies = { guarded: qPolicy("guarded") };
    const quotaObservations = { guarded: qObs("guarded", 75) };
    const cases = [
      { registry: { ...base, billingGuard: undefined }, error: "pool_billing_guard_invalid:guarded" },
      { registry: { ...base, billingGuard: "false" }, error: "pool_billing_guard_invalid:guarded" },
      { registry: { ...base, executor: "" }, error: "pool_executor_invalid:guarded" },
      { registry: { ...base, cadence: "unknown" }, error: "pool_cadence_invalid:guarded" },
      { registry: { ...base, limitKnown: undefined }, error: "pool_limit_known_invalid:guarded" },
    ];

    for (const entry of cases) {
      const plan = planQuotaFanout(wl(1), {
        policies: [entry.registry], quotaPolicies, quotaObservations,
        hostTelemetry: OK_TEL, nowMs: NOW,
      });
      assert.equal(plan.assignments.length, 0);
      assert.equal(plan.gate.reason, "scheduler_configuration_invalid");
      assert.ok(plan.configurationErrors.includes(entry.error));
    }

    const correctlyGuarded = planQuotaFanout(wl(1), {
      policies: [base], quotaPolicies, quotaObservations,
      hostTelemetry: OK_TEL, nowMs: NOW,
    });
    assert.equal(correctlyGuarded.assignments.length, 0);
    assert.deepEqual(correctlyGuarded.decisions[0].reasons, ["billing_guard_excluded"]);
  `);
});

test("STRIDECTL-QUOTA-SCHEDULER-CORE-001: core planning is deterministic with injected clock/telemetry", async () => {
  const script = `
    import assert from "node:assert/strict";
    import {
      planQuotaFanoutCore,
      recordPoolOutcomeCore,
      evaluateResourceGate,
      evaluatePoolPacing,
      resolveNextResetAt,
      DEFAULT_RESOURCE_GATE_CONFIG,
    } from "./src/runtime/quota-scheduler-core.ts";

    const policy = { pool: "p1", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false };
    const telemetry = { freeMemoryMb: 8192, loadAvg1m: 0.1, cpuCount: 8, platform: "linux" };
    const gate = evaluateResourceGate(telemetry, 0);
    assert.equal(gate.allowed, true);
    assert.equal(evaluateResourceGate(telemetry, DEFAULT_RESOURCE_GATE_CONFIG.maxConcurrentProcesses).reason, "resource_gate_busy");
    assert.deepEqual(evaluatePoolPacing(policy, null, 1000), {
      verdict: "rate_limit_only", reason: "provider_quota_available", nextEligibleAt: null,
    });
    assert.equal(resolveNextResetAt("rate_limit_only", 1000), null);
    assert.equal(resolveNextResetAt("5h", 1000), new Date(1000 + 5 * 60 * 60 * 1000).toISOString());

    const plan = planQuotaFanoutCore(
      [{ id: "w1", readOnly: true }],
      { policies: [policy], observations: {}, hostTelemetry: telemetry, nowMs: 1000 }
    );
    assert.equal(plan.nowMs, new Date(1000).toISOString());
    assert.equal(plan.gate.allowed, true);
    assert.equal(plan.decisions.length, 1);
    assert.equal(plan.decisions[0].pool, "p1");

    const failed1 = recordPoolOutcomeCore(
      { pool: "p1", consecutiveFailures: 0, cooldownUntil: null, callsIn5hWindow: 0, oldestCallAtMs: null },
      { status: "failed" },
      1000
    );
    assert.equal(failed1.consecutiveFailures, 1);
    assert.equal(failed1.cooldownUntil, new Date(1000 + 60_000).toISOString());
    assert.equal(failed1.oldestCallAtMs, 1000);
    const failed2 = recordPoolOutcomeCore(failed1, { status: "failed" }, 2000);
    assert.equal(failed2.cooldownUntil, new Date(2000 + 120_000).toISOString());
    const ok = recordPoolOutcomeCore(failed2, { status: "ok" }, 3000);
    assert.equal(ok.consecutiveFailures, 0);
    assert.equal(ok.cooldownUntil, null);
    assert.equal(ok.callsIn5hWindow, 3);
  `;
  await runTs(script);
});
