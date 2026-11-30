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
`;

test("1. Gate caps fan-out deterministically", async () => {
  await runTs(`${PRELUDE}
    const policies = Array.from({ length: 20 }, (_, i) => ({
      pool: \`p-\${i}\`, executor: "opencode", costTier: "daily", cadence: "rate_limit_only",
      cap5h: null, billingGuard: false, limitKnown: false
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

test("4. Boost near reset ranked first", async () => {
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
    assert.equal(plan.assignments[0].pool, "opencode-console-google");
    assert.equal(plan.assignments[0].verdict, "boost");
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

test("6. Hard 5h cap blocks pool when reached", async () => {
  await runTs(`${PRELUDE}
    const policies = [{ pool: "capped", executor: "opencode", costTier: "daily", cadence: "5h", cap5h: 1, billingGuard: false, limitKnown: true }];
    const plan = planQuotaFanout(wl(1), {
      policies, hostTelemetry: OK_TEL, nowMs: NOW,
      observations: { capped: { pool: "capped", remainingPct: 50, resetAt: null, cooldownUntil: null, callsIn5hWindow: 1, oldestCallAtMs: NOW - 1000, observedAt: new Date(NOW).toISOString(), source: "ledger" } }
    });
    assert.equal(plan.assignments.length, 0);
    assert.ok(plan.decisions[0].reasons.includes("five_hour_cap_reached"));
  `);
});

test("7. Advisory 5h pacing for uncapped pool adds suggestedDelayMs without excluding", async () => {
  await runTs(`${PRELUDE}
    const policies = [{ pool: "uncapped", executor: "opencode", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false }];
    const plan = planQuotaFanout(wl(1), {
      policies, hostTelemetry: OK_TEL, nowMs: NOW,
      observations: { uncapped: { pool: "uncapped", remainingPct: null, resetAt: null, cooldownUntil: null, callsIn5hWindow: 10, oldestCallAtMs: NOW - 60000, observedAt: new Date(NOW).toISOString(), source: "ledger" } }
    });
    assert.equal(plan.assignments.length, 1);
    assert.ok(plan.assignments[0].suggestedDelayMs > 0);
  `);
});

test("8. Monthly pool near 0% deferred with monthly reason", async () => {
  await runTs(`${PRELUDE}
    const policies = [DEFAULT_FREE_POOL_REGISTRY.find((p) => p.pool === "opencode-tidepool-free")];
    const plan = planQuotaFanout(wl(1), {
      policies, hostTelemetry: OK_TEL, nowMs: NOW,
      observations: { "opencode-tidepool-free": { pool: "opencode-tidepool-free", remainingPct: 3, resetAt: null, cooldownUntil: null, callsIn5hWindow: 0, observedAt: new Date(NOW).toISOString(), source: "provider" } }
    });
    assert.equal(plan.assignments.length, 0);
    assert.ok(plan.decisions[0].reasons.includes("monthly_reserve_exhausted"));
  `);
});

test("9. Reset timezone derives next America/Los_Angeles midnight for gemini-api-key", async () => {
  await runTs(`${PRELUDE}
    const reset = resolveNextResetAt("daily", NOW, "America/Los_Angeles");
    assert.ok(reset && reset.endsWith("T08:00:00.000Z"), \`expected LA midnight in PST (08:00Z), got \${reset}\`);
  `);
});

test("10. billingGuard excludes flagged pool by default and includes with allowGuardedPools", async () => {
  await runTs(`${PRELUDE}
    const policies = [{ pool: "guarded", executor: "opencode", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: true, limitKnown: false }];
    const p1 = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW });
    assert.equal(p1.assignments.length, 0);
    assert.ok(p1.decisions[0].reasons.includes("billing_guard_excluded"));
    const p2 = planQuotaFanout(wl(1), { policies, hostTelemetry: OK_TEL, nowMs: NOW, billingGuard: { enabled: true, allowGuardedPools: true } });
    assert.equal(p2.assignments.length, 1);
  `);
});

test("11. No tier escalation: weekly/monthly blocked for maxCostTier daily", async () => {
  await runTs(`${PRELUDE}
    const policies = [{ pool: "m1", executor: "vibe", costTier: "monthly", cadence: "monthly", cap5h: null, billingGuard: false, limitKnown: true }];
    const plan = planQuotaFanout(wl(1, { maxCostTier: "daily" }), { policies, hostTelemetry: OK_TEL, nowMs: NOW });
    assert.equal(plan.assignments.length, 0);
    assert.equal(plan.deferred[0].reason, "tier_escalation_blocked");
    assert.equal(plan.escalation, "none");
  `);
});

test("12. Fail-closed fallback: guarded pool never substituted when free pools exhausted", async () => {
  await runTs(`${PRELUDE}
    const policies = [
      { pool: "free1", executor: "opencode", costTier: "daily", cadence: "daily", cap5h: null, billingGuard: false, limitKnown: true },
      { pool: "guarded1", executor: "opencode", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: true, limitKnown: false }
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
