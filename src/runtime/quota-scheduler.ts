/**
 * Phase 4 — Pure Quota-Aware Workload Scheduler (`STRIDECTL-QUOTA-SCHEDULER-001`).
 *
 * Strictly planning-only: no process spawning, no filesystem writes, no network calls,
 * and no ExecutionSupervisor coupling. All clocks, telemetry, and quota observations
 * are injectable for deterministic offline evaluation across Linux, macOS, and Windows.
 *
 * STRIDECTL-QUOTA-SCHEDULER-CORE-001: the planning algebra lives in
 * `quota-scheduler-core.ts`; this module resolves the wall clock and host
 * telemetry, then delegates.
 */
import os from "node:os";
import {
  planQuotaFanoutCore,
  recordPoolOutcomeCore,
  type HostTelemetry,
  type PoolCooldownState,
  type PoolDecision,
  type PoolObservation,
  type SchedulerOptions,
  type SchedulerPlan,
  type WorkloadSpec,
} from "./quota-scheduler-core.js";

export {
  DEFAULT_FREE_POOL_REGISTRY,
  DEFAULT_RESOURCE_GATE_CONFIG,
  evaluatePoolPacing,
  evaluateResourceGate,
  resolveNextResetAt,
} from "./quota-scheduler-core.js";
export type {
  Assignment,
  HostTelemetry,
  PacingVerdict,
  PoolCadence,
  PoolCooldownState,
  PoolDecision,
  PoolObservation,
  PoolObservationSource,
  PoolPacing,
  PoolPolicy,
  ResourceGateConfig,
  ResourceGateResult,
  SchedulerOptions,
  SchedulerPlan,
  WorkloadSpec,
} from "./quota-scheduler-core.js";

export function gatherHostTelemetry(injected?: {
  freemem?: () => number;
  loadavg?: () => number[];
  cpuCount?: () => number;
  platform?: string;
}): HostTelemetry {
  const freememFn = injected?.freemem ?? os.freemem;
  const loadavgFn = injected?.loadavg ?? os.loadavg;
  const cpuCountFn = injected?.cpuCount ?? (() => Math.max(1, os.cpus().length));
  const platform = injected?.platform ?? process.platform;
  const freeMemoryMb = Math.floor(freememFn() / (1024 * 1024));
  const loadAvg1m = loadavgFn()[0] ?? 0;
  const cpuCount = Math.max(1, cpuCountFn());
  return { freeMemoryMb, loadAvg1m, cpuCount, platform };
}

export function planQuotaFanout(
  workloads: readonly WorkloadSpec[],
  opts: SchedulerOptions = {}
): SchedulerPlan {
  return planQuotaFanoutCore(workloads, {
    ...opts,
    nowMs: opts.nowMs ?? Date.now(),
    hostTelemetry: opts.hostTelemetry ?? gatherHostTelemetry(),
  });
}

export function recordPoolOutcome(
  state: PoolCooldownState,
  outcome: { status: "ok" | "failed"; errorCode?: string },
  nowMs = Date.now()
): PoolCooldownState {
  return recordPoolOutcomeCore(state, outcome, nowMs);
}
