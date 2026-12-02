import test from "node:test";
import assert from "node:assert/strict";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";

import { register } from "tsx/esm/api";
register();
const {
  claimQuotaDispatch: commitQuotaDispatch,
  getQuotaSchedulerStateDirectory,
  inspectQuotaSchedulerCursor,
  QuotaJournalError,
  recordQuotaDispatchOutcome,
  recoverQuotaSchedulerCursor,
} = await import("../src/runtime/quota-journal.ts");

const T0 = "2026-12-02T10:00:00.000Z";
const T1 = "2026-12-02T10:01:00.000Z";
const T2 = "2026-12-02T10:02:00.000Z";
const POLICY_EVIDENCE = {
  source: "provider_documentation",
  reference: "offline journal test fixture",
  verified_at: "2026-12-01T00:00:00.000Z",
};

function testQuotaPolicy(poolId) {
  return {
    schema_version: 1,
    pool_id: poolId,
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
  };
}

function testQuotaObservation(poolId, timestamp) {
  const observedAt = timestamp ?? T0;
  return {
    pool_id: poolId,
    quota_dimension: "requests-per-day",
    source: "provider",
    observed_at: observedAt,
    remaining: { value: 75, unit: "requests", scope: "test-project" },
    limit: { value: 100, unit: "requests", scope: "test-project" },
    reset_at: new Date(Date.parse(observedAt) + 60 * 60 * 1000).toISOString(),
    reset_source: { provider: "TestProvider", field: "reset_at" },
    quality: "valid",
  };
}

async function claimQuotaDispatch(options) {
  const timestamp = options.timestamp ?? T0;
  const evidenceTimestamp = Number.isFinite(Date.parse(timestamp)) ? timestamp : T0;
  return commitQuotaDispatch({
    ...options,
    quotaPolicy: testQuotaPolicy(options.poolId),
    quotaObservation: testQuotaObservation(options.poolId, evidenceTimestamp),
    eligibilityContext: {
      nowMs: Date.parse(evidenceTimestamp),
      billingAllowed: true,
      executorAvailable: true,
    },
  });
}

async function withStateDir(fn) {
  const root = await mkdtemp(join(tmpdir(), "stridectl-quota-journal-"));
  const stateDir = join(root, "state");
  try {
    await mkdir(stateDir, { recursive: true });
    await fn(stateDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function expectQuotaError(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof QuotaJournalError);
    assert.equal(error.code, code);
    return true;
  });
}

test("1. Default state directory resolves beneath the supplied home", () => {
  const homeDir = "/tmp/example-home";
  assert.equal(
    getQuotaSchedulerStateDirectory(homeDir),
    join(homeDir, ".stridectl", "quota-scheduler")
  );
});

test("2. Recovery initializes a v1 cursor and is idempotent", async () => {
  await withStateDir(async (stateDir) => {
    const first = await recoverQuotaSchedulerCursor({ stateDir });
    assert.deepEqual(first.cursor, {
      schema_version: 1,
      last_pool: null,
      generation: 0,
      last_dispatch_id: null,
      updated_at: null,
    });
    assert.equal(first.recovered, true);
    assert.equal(first.journalEventCount, 0);

    const second = await recoverQuotaSchedulerCursor({ stateDir });
    assert.deepEqual(second.cursor, first.cursor);
    assert.equal(second.recovered, false);
  });
});

test("3. Claim appends a durable commit, advances cursor once, and creates private state files", async () => {
  await withStateDir(async (stateDir) => {
    const result = await claimQuotaDispatch({
      stateDir,
      dispatchId: "dispatch-a",
      poolId: "pool-a",
      expectedGeneration: 0,
      timestamp: T0,
    });
    assert.equal(result.committed, true);
    assert.equal(result.idempotent, false);
    assert.equal(result.cursor.generation, 1);
    assert.equal(result.cursor.last_pool, "pool-a");
    assert.equal(result.cursor.last_dispatch_id, "dispatch-a");

    const journal = await readFile(join(stateDir, "dispatch-journal.jsonl"), "utf8");
    const events = journal.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "CLAIM_COMMITTED");
    assert.equal(events[0].previous_generation, 0);
    assert.equal(events[0].next_generation, 1);

    const snapshot = JSON.parse(await readFile(join(stateDir, "cursor.json"), "utf8"));
    assert.deepEqual(snapshot, result.cursor);

    if (process.platform !== "win32") {
      assert.equal((await stat(join(stateDir, "cursor.json"))).mode & 0o777, 0o600);
      assert.equal((await stat(join(stateDir, "dispatch-journal.jsonl"))).mode & 0o777, 0o600);
    }
  });
});

test("4. Duplicate same-pool retry is idempotent even after a later dispatch", async () => {
  await withStateDir(async (stateDir) => {
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      expectedGeneration: 0, timestamp: T0,
    });
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-b", poolId: "pool-b",
      expectedGeneration: 1, timestamp: T1,
    });

    const retry = await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      expectedGeneration: 0, timestamp: T2,
    });
    assert.equal(retry.idempotent, true);
    assert.equal(retry.claim.dispatch_id, "dispatch-a");
    assert.equal(retry.cursor.generation, 2);
    assert.equal(retry.cursor.last_pool, "pool-b");

    const journal = await readFile(join(stateDir, "dispatch-journal.jsonl"), "utf8");
    assert.equal(journal.trim().split("\n").length, 2);
  });
});

test("5. Reusing a committed dispatch ID for another pool is an integrity conflict", async () => {
  await withStateDir(async (stateDir) => {
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      expectedGeneration: 0, timestamp: T0,
    });
    await expectQuotaError(
      claimQuotaDispatch({
        stateDir, dispatchId: "dispatch-a", poolId: "pool-b",
        expectedGeneration: 1, timestamp: T1,
      }),
      "journal_dispatch_conflict"
    );
    const recovered = await recoverQuotaSchedulerCursor({ stateDir });
    assert.equal(recovered.cursor.generation, 1);
  });
});

test("6. Stale generations are rejected without appending a claim", async () => {
  await withStateDir(async (stateDir) => {
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      expectedGeneration: 0, timestamp: T0,
    });
    await expectQuotaError(
      claimQuotaDispatch({
        stateDir, dispatchId: "dispatch-b", poolId: "pool-b",
        expectedGeneration: 0, timestamp: T1,
      }),
      "stale_generation"
    );
    const journal = await readFile(join(stateDir, "dispatch-journal.jsonl"), "utf8");
    assert.equal(journal.trim().split("\n").length, 1);
  });
});

test("7. Concurrent writers serialize; only one expected-generation claim commits", async () => {
  await withStateDir(async (stateDir) => {
    const results = await Promise.allSettled([
      claimQuotaDispatch({
        stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
        expectedGeneration: 0, timestamp: T0,
      }),
      claimQuotaDispatch({
        stateDir, dispatchId: "dispatch-b", poolId: "pool-b",
        expectedGeneration: 0, timestamp: T1,
      }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result) => result.status === "rejected");
    assert.ok(rejected);
    assert.ok(rejected.reason instanceof QuotaJournalError);
    assert.equal(rejected.reason.code, "stale_generation");
    const state = await recoverQuotaSchedulerCursor({ stateDir });
    assert.equal(state.cursor.generation, 1);
    assert.equal(state.journalEventCount, 1);
  });
});

test("8. Crash after CLAIM_COMMITTED but before cursor replacement recovers from journal", async () => {
  await withStateDir(async (stateDir) => {
    const committedEvent = {
      schema_version: 1,
      event: "CLAIM_COMMITTED",
      dispatch_id: "dispatch-crash",
      pool_id: "pool-crash",
      previous_generation: 0,
      next_generation: 1,
      timestamp: T0,
    };
    await writeFile(
      join(stateDir, "dispatch-journal.jsonl"),
      `${JSON.stringify(committedEvent)}\n`,
      { mode: 0o600 }
    );
    // No cursor.json is written: this is the crash window after journal fsync.
    const recovered = await recoverQuotaSchedulerCursor({ stateDir });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.cursor.generation, 1);
    assert.equal(recovered.cursor.last_dispatch_id, "dispatch-crash");

    const retry = await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-crash", poolId: "pool-crash",
      expectedGeneration: 0, timestamp: T1,
    });
    assert.equal(retry.idempotent, true);
    assert.equal(retry.cursor.generation, 1);
    assert.equal((await readFile(join(stateDir, "dispatch-journal.jsonl"), "utf8")).trim().split("\n").length, 1);
  });
});

test("9. Lagging cursor snapshot is advanced from contiguous journal history", async () => {
  await withStateDir(async (stateDir) => {
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      expectedGeneration: 0, timestamp: T0,
    });
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-b", poolId: "pool-b",
      expectedGeneration: 1, timestamp: T1,
    });
    await writeFile(join(stateDir, "cursor.json"), JSON.stringify({
      schema_version: 1,
      last_pool: "pool-a",
      generation: 1,
      last_dispatch_id: "dispatch-a",
      updated_at: T0,
    }));

    const recovered = await recoverQuotaSchedulerCursor({ stateDir });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.cursor.generation, 2);
    assert.equal(recovered.cursor.last_pool, "pool-b");
  });
});

test("10. Corrupt JSON cursor snapshot is rebuilt from the authoritative journal", async () => {
  await withStateDir(async (stateDir) => {
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      expectedGeneration: 0, timestamp: T0,
    });
    await writeFile(join(stateDir, "cursor.json"), "{truncated");
    const recovered = await recoverQuotaSchedulerCursor({ stateDir });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.cursor.generation, 1);
  });
});

test("11. Unknown cursor schema and cursor generations ahead of journal fail closed", async () => {
  await withStateDir(async (stateDir) => {
    await writeFile(join(stateDir, "cursor.json"), JSON.stringify({
      schema_version: 2,
      last_pool: null,
      generation: 0,
      last_dispatch_id: null,
      updated_at: null,
    }));
    await expectQuotaError(recoverQuotaSchedulerCursor({ stateDir }), "cursor_schema_unsupported");
  });

  await withStateDir(async (stateDir) => {
    await writeFile(join(stateDir, "cursor.json"), JSON.stringify({
      schema_version: 1,
      last_pool: "pool-a",
      generation: 1,
      last_dispatch_id: "dispatch-a",
      updated_at: T0,
    }));
    await expectQuotaError(recoverQuotaSchedulerCursor({ stateDir }), "cursor_ahead_of_journal");
  });
});

test("12. Journal corruption, unsupported versions, and generation gaps fail closed", async () => {
  await withStateDir(async (stateDir) => {
    await writeFile(join(stateDir, "dispatch-journal.jsonl"), "{broken\n");
    await expectQuotaError(recoverQuotaSchedulerCursor({ stateDir }), "journal_corrupt");
  });

  await withStateDir(async (stateDir) => {
    await writeFile(join(stateDir, "dispatch-journal.jsonl"), JSON.stringify({
      schema_version: 9,
      event: "CLAIM_COMMITTED",
      dispatch_id: "dispatch-a",
      pool_id: "pool-a",
      previous_generation: 0,
      next_generation: 1,
      timestamp: T0,
    }) + "\n");
    await expectQuotaError(recoverQuotaSchedulerCursor({ stateDir }), "journal_schema_unsupported");
  });

  await withStateDir(async (stateDir) => {
    await writeFile(join(stateDir, "dispatch-journal.jsonl"), JSON.stringify({
      schema_version: 1,
      event: "CLAIM_COMMITTED",
      dispatch_id: "dispatch-a",
      pool_id: "pool-a",
      previous_generation: 4,
      next_generation: 5,
      timestamp: T0,
    }) + "\n");
    await expectQuotaError(recoverQuotaSchedulerCursor({ stateDir }), "journal_generation_mismatch");
  });
});

test("13. Dispatch outcomes are separate, idempotent, and cannot rewrite terminal results", async () => {
  await withStateDir(async (stateDir) => {
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      expectedGeneration: 0, timestamp: T0,
    });
    const unknown = await recordQuotaDispatchOutcome({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      outcome: "unknown", timestamp: T1,
    });
    assert.equal(unknown.currentOutcome, "unknown");
    const confirmed = await recordQuotaDispatchOutcome({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      outcome: "confirmed", timestamp: T2,
    });
    assert.equal(confirmed.currentOutcome, "confirmed");
    const repeat = await recordQuotaDispatchOutcome({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      outcome: "confirmed", timestamp: T2,
    });
    assert.equal(repeat.idempotent, true);
    await expectQuotaError(
      recordQuotaDispatchOutcome({
        stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
        outcome: "failed", timestamp: T2,
      }),
      "dispatch_outcome_conflict"
    );
    const state = await recoverQuotaSchedulerCursor({ stateDir });
    assert.equal(state.cursor.generation, 1);
    assert.equal(state.dispatchOutcomes["dispatch-a"], "confirmed");
  });
});

test("14. Outcome writes require an existing matching claim", async () => {
  await withStateDir(async (stateDir) => {
    await expectQuotaError(
      recordQuotaDispatchOutcome({
        stateDir, dispatchId: "missing", poolId: "pool-a",
        outcome: "confirmed", timestamp: T0,
      }),
      "dispatch_not_found"
    );
  });
});

test("15. Live lock times out without stealing; stale same-host lock can be reclaimed", async () => {
  await withStateDir(async (stateDir) => {
    const lockDir = join(stateDir, "scheduler.lock");
    await mkdir(lockDir);
    await writeFile(join(lockDir, "owner.json"), JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: "live-lock",
      acquired_at: T0,
    }));
    await expectQuotaError(
      recoverQuotaSchedulerCursor({ stateDir, lockTimeoutMs: 20, lockPollMs: 2 }),
      "lock_timeout"
    );
    assert.equal(await readFile(join(lockDir, "owner.json"), "utf8").then(() => true), true);
  });

  await withStateDir(async (stateDir) => {
    const lockDir = join(stateDir, "scheduler.lock");
    await mkdir(lockDir);
    await writeFile(join(lockDir, "owner.json"), JSON.stringify({
      pid: process.pid + 10_000_000,
      host: hostname(),
      token: "dead-lock",
      acquired_at: T0,
    }));
    const recovered = await recoverQuotaSchedulerCursor({ stateDir, lockTimeoutMs: 100, lockPollMs: 2 });
    assert.equal(recovered.cursor.generation, 0);
    assert.equal(recovered.recovered, true);
  });
});

test("16. Malformed inputs are rejected before state mutation", async () => {
  await withStateDir(async (stateDir) => {
    for (const invalid of [
      { dispatchId: "", poolId: "pool-a", expectedGeneration: 0 },
      { dispatchId: "dispatch-a", poolId: "", expectedGeneration: 0 },
      { dispatchId: "dispatch-a", poolId: "pool-a", expectedGeneration: -1 },
      { dispatchId: "dispatch-a", poolId: "pool-a", expectedGeneration: 0, timestamp: "today" },
    ]) {
      await assert.rejects(
        claimQuotaDispatch({ stateDir, timestamp: T0, ...invalid }),
        (error) => error instanceof QuotaJournalError && error.code === "invalid_input"
      );
    }
    assert.equal(await readFile(join(stateDir, "dispatch-journal.jsonl"), "utf8").then(() => true).catch(() => false), false);
  });
});


test("17. New claims fail closed when finite quota evidence is missing or exhausted", async () => {
  await withStateDir(async (stateDir) => {
    await assert.rejects(
      commitQuotaDispatch({
        stateDir,
        dispatchId: "dispatch-no-quota",
        poolId: "pool-a",
        expectedGeneration: 0,
        timestamp: T0,
        quotaPolicy: testQuotaPolicy("pool-a"),
        quotaObservation: null,
        eligibilityContext: {
          nowMs: Date.parse(T0),
          billingAllowed: true,
          executorAvailable: true,
        },
      }),
      (error) => error instanceof QuotaJournalError &&
        error.code === "pool_not_eligible" &&
        error.details.reasons.includes("quota_observation_missing")
    );

    await assert.rejects(
      commitQuotaDispatch({
        stateDir,
        dispatchId: "dispatch-exhausted",
        poolId: "pool-a",
        expectedGeneration: 0,
        timestamp: T0,
        quotaPolicy: testQuotaPolicy("pool-a"),
        quotaObservation: {
          ...testQuotaObservation("pool-a", T0),
          remaining: { value: 0, unit: "requests", scope: "test-project" },
        },
        eligibilityContext: {
          nowMs: Date.parse(T0),
          billingAllowed: true,
          executorAvailable: true,
        },
      }),
      (error) => error instanceof QuotaJournalError &&
        error.code === "pool_not_eligible" &&
        error.details.reasons.includes("quota_exhausted")
    );

    const recovered = await recoverQuotaSchedulerCursor({ stateDir });
    assert.equal(recovered.cursor.generation, 0);
    assert.equal(recovered.journalEventCount, 0);
  });
});


test("18. Read-only cursor inspection follows journal authority without creating or repairing files", async () => {
  const root = await mkdtemp(join(tmpdir(), "stridectl-quota-inspect-"));
  const absentDir = join(root, "not-created");
  try {
    const empty = await inspectQuotaSchedulerCursor({ stateDir: absentDir });
    assert.equal(empty.cursor.generation, 0);
    assert.equal(empty.recoveryRequired, true);
    await assert.rejects(() => stat(absentDir));

    const stateDir = join(root, "existing");
    await mkdir(stateDir);
    await claimQuotaDispatch({
      stateDir, dispatchId: "dispatch-a", poolId: "pool-a",
      expectedGeneration: 0, timestamp: T0,
    });
    const cursorPath = join(stateDir, "cursor.json");
    await writeFile(cursorPath, JSON.stringify({
      schema_version: 1,
      last_pool: null,
      generation: 0,
      last_dispatch_id: null,
      updated_at: null,
    }));
    const before = await readFile(cursorPath, "utf8");

    const inspection = await inspectQuotaSchedulerCursor({ stateDir });
    assert.equal(inspection.cursor.generation, 1);
    assert.equal(inspection.cursor.last_pool, "pool-a");
    assert.equal(inspection.snapshotGeneration, 0);
    assert.equal(inspection.recoveryRequired, true);
    assert.equal(await readFile(cursorPath, "utf8"), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("19. Concurrent read-only cursor inspections observe consistent or lagging snapshots, never snapshot-ahead races", async () => {
  await withStateDir(async (stateDir) => {
    await recoverQuotaSchedulerCursor({ stateDir });

    for (let generation = 0; generation < 25; generation += 1) {
      const inspections = Array.from({ length: 6 }, () =>
        inspectQuotaSchedulerCursor({ stateDir })
      );
      const claim = claimQuotaDispatch({
        stateDir,
        dispatchId: `concurrent-${generation}`,
        poolId: `pool-${generation}`,
        expectedGeneration: generation,
        timestamp: T0,
      });

      const [claimResult, ...views] = await Promise.all([claim, ...inspections]);
      assert.equal(claimResult.cursor.generation, generation + 1);
      for (const view of views) {
        assert.ok(view.snapshotGeneration === null ||
          view.snapshotGeneration <= view.cursor.generation);
        if (view.recoveryRequired) {
          assert.ok(view.snapshotGeneration === null ||
            view.snapshotGeneration < view.cursor.generation);
        }
      }
    }

    const finalView = await inspectQuotaSchedulerCursor({ stateDir });
    assert.equal(finalView.cursor.generation, 25);
    assert.equal(finalView.recoveryRequired, false);
  });
});
