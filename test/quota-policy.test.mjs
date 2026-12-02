import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PRELUDE = `
import assert from "node:assert/strict";
import {
  validateQuotaPolicy,
  validateQuotaObservation,
  evaluateQuotaEligibility,
} from "./src/runtime/quota-policy.ts";

const NOW = Date.parse("2026-12-02T10:00:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const evidence = {
  source: "provider_documentation",
  reference: "provider quota documentation, section 4",
  verified_at: "2026-12-01T00:00:00.000Z",
};
const policy = (overrides = {}) => ({
  schema_version: 1,
  pool_id: "pool-a",
  quotaWindow: {
    kind: "rolling",
    period: { value: 1, unit: "days" },
    scope: "project-a",
    evidence: { ...evidence },
  },
  hardLimit: {
    kind: "finite",
    value: 100,
    unit: "requests",
    dimension: "requests-per-day",
    scope: "project-a",
    evidence: { ...evidence },
  },
  reservePolicy: { kind: "none", evidence: { ...evidence } },
  observationMaxAge: {
    value: 15,
    unit: "minutes",
    evidence: { ...evidence },
  },
  unknownQuotaPolicy: "fail_closed",
  resetSource: {
    kind: "provider_timestamp",
    provider: "ExampleProvider",
    field: "reset_at",
    evidence: { ...evidence },
  },
  ...overrides,
});
const observation = (overrides = {}) => ({
  pool_id: "pool-a",
  quota_dimension: "requests-per-day",
  source: "provider",
  observed_at: NOW_ISO,
  remaining: { value: 50, unit: "requests", scope: "project-a" },
  limit: { value: 100, unit: "requests", scope: "project-a" },
  reset_at: "2026-12-02T12:00:00.000Z",
  reset_source: { provider: "ExampleProvider", field: "reset_at" },
  quality: "valid",
  ...overrides,
});
const context = (overrides = {}) => ({
  nowMs: NOW,
  billingAllowed: true,
  executorAvailable: true,
  ...overrides,
});
`;

async function runTs(body) {
  await execFileAsync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", `${PRELUDE}\n${body}`],
    {
      cwd: process.cwd(),
      env: process.env,
      maxBuffer: 1024 * 1024,
    }
  );
}

test("1. Accepts a complete v1 finite quota policy", async () => {
  await runTs(`
    const result = validateQuotaPolicy(policy());
    assert.equal(result.valid, true);
    assert.equal(result.value.schema_version, 1);
    assert.deepEqual(result.errors, []);
  `);
});

test("2. Rejects unknown schema versions, unknown fields, and missing thresholds", async () => {
  await runTs(`
    assert.equal(validateQuotaPolicy(policy({ schema_version: 2 })).valid, false);
    assert.ok(validateQuotaPolicy(policy({ unexpected: true })).errors.some((e) => e.includes("unsupported field")));
    const incomplete = policy();
    delete incomplete.observationMaxAge;
    assert.equal(validateQuotaPolicy(incomplete).valid, false);
  `);
});

test("3. Finite pools fail closed when observations are absent", async () => {
  await runTs(`
    const result = evaluateQuotaEligibility(policy(), null, context());
    assert.equal(result.eligible, false);
    assert.deepEqual(result.reasons, ["quota_observation_missing"]);
    assert.ok(result.notes.includes("unknownQuotaPolicy=fail_closed"));
  `);
});

test("4. Fresh valid observations admit finite pools; stale observations do not", async () => {
  await runTs(`
    assert.equal(evaluateQuotaEligibility(policy(), observation(), context()).eligible, true);
    const stale = observation({ observed_at: new Date(NOW - 16 * 60_000).toISOString() });
    const result = evaluateQuotaEligibility(policy(), stale, context());
    assert.equal(result.eligible, false);
    assert.deepEqual(result.reasons, ["quota_observation_stale"]);
  `);
});

test("5. Ambiguous, invalid, future, and malformed observations fail closed", async () => {
  await runTs(`
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), observation({ quality: "ambiguous" }), context()).reasons,
      ["quota_observation_ambiguous"]
    );
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), observation({ quality: "invalid" }), context()).reasons,
      ["quota_observation_invalid"]
    );
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), observation({ observed_at: new Date(NOW + 1000).toISOString() }), context()).reasons,
      ["quota_observation_from_future"]
    );
    const malformed = observation({ remaining: { value: -1, unit: "requests", scope: "project-a" } });
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), malformed, context()).reasons,
      ["quota_observation_invalid"]
    );
  `);
});

test("6. Observation identity, dimension, unit, scope, and configured limit must match", async () => {
  await runTs(`
    for (const altered of [
      observation({ pool_id: "pool-b" }),
      observation({ quota_dimension: "tokens" }),
      observation({ remaining: { value: 50, unit: "tokens", scope: "project-a" } }),
      observation({ limit: { value: 99, unit: "requests", scope: "project-a" } }),
      observation({ remaining: { value: 50, unit: "requests", scope: "another-project" } }),
      observation({ source: "ledger" }),
      observation({ reset_source: { provider: "OtherProvider", field: "reset_at" } }),
      observation({ reset_source: { provider: "ExampleProvider", field: "different_field" } }),
    ]) {
      assert.equal(evaluateQuotaEligibility(policy(), altered, context()).eligible, false);
      assert.deepEqual(evaluateQuotaEligibility(policy(), altered, context()).reasons, ["quota_observation_invalid"]);
    }
    assert.equal(validateQuotaObservation(observation(), policy()).valid, true);
  `);
});

test("7. Exhaustion remains blocked until a fresh positive post-reset observation", async () => {
  await runTs(`
    const beforeReset = observation({
      remaining: { value: 0, unit: "requests", scope: "project-a" },
      reset_at: "2026-12-02T11:00:00.000Z",
    });
    const blocked = evaluateQuotaEligibility(policy(), beforeReset, context());
    assert.equal(blocked.eligible, false);
    assert.deepEqual(blocked.reasons, ["quota_exhausted"]);
    assert.equal(blocked.nextEligibleAt, beforeReset.reset_at);

    const elapsedButStillZero = observation({
      remaining: { value: 0, unit: "requests", scope: "project-a" },
      observed_at: "2026-12-02T09:59:00.000Z",
      reset_at: "2026-12-02T09:00:00.000Z",
    });
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), elapsedButStillZero, context()).reasons,
      ["quota_exhausted_reset_unconfirmed"]
    );

    const noResetEvidence = observation({
      remaining: { value: 0, unit: "requests", scope: "project-a" },
      reset_at: null,
      reset_source: null,
    });
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), noResetEvidence, context()).reasons,
      ["quota_exhausted_reset_unknown"]
    );

    const positiveBeforeReset = observation({
      observed_at: "2026-12-02T09:50:00.000Z",
      remaining: { value: 25, unit: "requests", scope: "project-a" },
      reset_at: "2026-12-02T09:55:00.000Z",
    });
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), positiveBeforeReset, context()).reasons,
      ["quota_reset_observation_precedes_reset"]
    );

    const resetConfirmed = observation({
      observed_at: "2026-12-02T09:55:00.000Z",
      remaining: { value: 25, unit: "requests", scope: "project-a" },
      reset_at: "2026-12-02T09:00:00.000Z",
    });
    assert.equal(
      evaluateQuotaEligibility(policy(), resetConfirmed, context()).eligible,
      true
    );
  `);
});

test("8. Explicit absolute and fractional reserves are enforced without universal defaults", async () => {
  await runTs(`
    const absolute = policy({
      reservePolicy: { kind: "absolute", amount: 20, unit: "requests", evidence: { ...evidence } },
    });
    assert.deepEqual(
      evaluateQuotaEligibility(absolute, observation({ remaining: { value: 20, unit: "requests", scope: "project-a" } }), context()).reasons,
      ["quota_reserve_reached"]
    );
    const fraction = policy({
      reservePolicy: { kind: "fraction", fraction: 0.25, evidence: { ...evidence } },
    });
    assert.deepEqual(
      evaluateQuotaEligibility(fraction, observation({ remaining: { value: 25, unit: "requests", scope: "project-a" } }), context()).reasons,
      ["quota_reserve_reached"]
    );
    assert.equal(evaluateQuotaEligibility(policy(), observation(), context()).eligible, true);
    assert.equal(validateQuotaPolicy(policy({ reservePolicy: { kind: "fraction", fraction: 1, evidence: { ...evidence } } })).valid, false);
  `);
});

test("9. Verified unlimited pools are distinct from finite pools with missing observations", async () => {
  await runTs(`
    const unlimited = policy({
      quotaWindow: { kind: "none", period: null, scope: "project-a", evidence: { ...evidence } },
      hardLimit: {
        kind: "unlimited",
        dimension: "requests",
        scope: "project-a",
        evidence: { ...evidence },
      },
      reservePolicy: { kind: "none", evidence: { ...evidence } },
      resetSource: { kind: "none", evidence: { ...evidence } },
    });
    const result = evaluateQuotaEligibility(unlimited, null, context());
    assert.equal(result.eligible, true);
    assert.ok(result.notes.includes("verified_unlimited_pool"));
    assert.equal(validateQuotaPolicy(unlimited).valid, true);

    const invalidUnlimited = policy({
      hardLimit: { kind: "unlimited", dimension: "requests", scope: "project-a", evidence: { ...evidence } },
    });
    assert.equal(validateQuotaPolicy(invalidUnlimited).valid, false);
  `);
});

test("10. Billing, executor, and cooldown gates are applied before quota admission", async () => {
  await runTs(`
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), observation(), context({ billingAllowed: false })).reasons,
      ["billing_guard_excluded"]
    );
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), observation(), context({ executorAvailable: false })).reasons,
      ["executor_unavailable"]
    );
    const cooldown = evaluateQuotaEligibility(
      policy(),
      observation(),
      context({ cooldownUntil: "2026-12-02T10:05:00.000Z" })
    );
    assert.deepEqual(cooldown.reasons, ["pool_cooldown"]);
    assert.equal(cooldown.nextEligibleAt, "2026-12-02T10:05:00.000Z");
  `);
});

test("11. Invalid policy evidence, reset semantics, age units, and contexts fail closed", async () => {
  await runTs(`
    const missingEvidence = policy({
      observationMaxAge: { value: 10, unit: "minutes", evidence: null },
    });
    assert.equal(validateQuotaPolicy(missingEvidence).valid, false);

    const finiteWithoutReset = policy({ resetSource: { kind: "none", evidence: { ...evidence } } });
    assert.equal(validateQuotaPolicy(finiteWithoutReset).valid, false);

    const badAge = policy({
      observationMaxAge: { value: 10, unit: "fortnights", evidence: { ...evidence } },
    });
    assert.equal(validateQuotaPolicy(badAge).valid, false);

    const overflowAge = policy({
      observationMaxAge: { value: 1e308, unit: "days", evidence: { ...evidence } },
    });
    assert.equal(validateQuotaPolicy(overflowAge).valid, false);
    assert.deepEqual(
      evaluateQuotaEligibility(overflowAge, observation({
        observed_at: "2000-01-01T00:00:00.000Z",
      }), context()).reasons,
      ["policy_invalid"]
    );

    const finiteButOutOfDateRange = policy({
      observationMaxAge: { value: 100_000_001, unit: "days", evidence: { ...evidence } },
    });
    assert.equal(validateQuotaPolicy(finiteButOutOfDateRange).valid, false);

    const maximumSupportedAge = policy({
      observationMaxAge: { value: 100_000_000, unit: "days", evidence: { ...evidence } },
    });
    assert.equal(validateQuotaPolicy(maximumSupportedAge).valid, true);

    assert.deepEqual(
      evaluateQuotaEligibility(policy(), observation(), context({ nowMs: Number.NaN })).reasons,
      ["eligibility_context_invalid"]
    );
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), observation(), context({ cooldownUntil: "tomorrow" })).reasons,
      ["eligibility_context_invalid"]
    );
  `);
});

test("12. Observation freshness accepts the exact max-age boundary", async () => {
  await runTs(`
    const atBoundary = observation({
      observed_at: new Date(NOW - 15 * 60_000).toISOString(),
    });
    assert.equal(evaluateQuotaEligibility(policy(), atBoundary, context()).eligible, true);
    const oneMsTooOld = observation({
      observed_at: new Date(NOW - 15 * 60_000 - 1).toISOString(),
    });
    assert.deepEqual(
      evaluateQuotaEligibility(policy(), oneMsTooOld, context()).reasons,
      ["quota_observation_stale"]
    );
  `);
});
