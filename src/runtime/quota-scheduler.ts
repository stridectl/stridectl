/**
 * Phase 4 — Pure Quota-Aware Workload Scheduler (`STRIDECTL-QUOTA-SCHEDULER-001`).
 *
 * Strictly planning-only: no process spawning, no filesystem writes, no network calls,
 * and no ExecutionSupervisor coupling. All clocks, telemetry, and quota observations
 * are injectable for deterministic offline evaluation across Linux, macOS, and Windows.
 */
import os from "node:os";

export type PoolCadence = "5h" | "daily" | "weekly" | "monthly" | "rate_limit_only";
export type CostTier = "local" | "daily" | "weekly" | "monthly";

const COST_TIER_RANK: Record<CostTier, number> = {
  local: 0,
  daily: 1,
  weekly: 2,
  monthly: 3,
};

export interface PoolPolicy {
  pool: string;
  executor: string;
  costTier: CostTier;
  cadence: PoolCadence;
  cap5h: number | null;
  softBudget5h?: number | null;
  billingGuard: boolean;
  limitKnown: boolean;
  dailyLimit?: number | null;
  quotaWindow?: "day" | "week" | "month";
  resetTimeZone?: string;
  maxConcurrency?: number;
  capabilities?: readonly string[];
  mutateCapable?: boolean;
}

export interface PoolObservation {
  pool: string;
  remainingPct: number | null;
  resetAt: string | null;
  cooldownUntil: string | null;
  callsIn5hWindow: number;
  oldestCallAtMs?: number | null;
  observedBurnRatePerHour?: number;
  observedAt: string;
  source: "ledger" | "provider" | "operator" | "default";
}

export interface PoolObservationSource {
  getObservation(pool: string): PoolObservation | null;
}

export interface WorkloadSpec {
  id: string;
  readOnly: boolean;
  requiredCapabilities?: string[];
  maxCostTier?: CostTier;
}

export interface ResourceGateConfig {
  maxConcurrentProcesses: number;
  minFreeMemoryMb: number;
  maxLoadAvgRatio: number;
  retryAfterMs: number;
}

export interface HostTelemetry {
  freeMemoryMb: number;
  loadAvg1m: number;
  cpuCount: number;
  platform: string;
}

export interface ResourceGateResult {
  allowed: boolean;
  reason: string | null;
  retryAfterMs: number;
  notes: string[];
  telemetry: HostTelemetry;
  config: ResourceGateConfig;
}

export type PacingVerdict =
  | "boost"
  | "normal"
  | "rate_limit_only"
  | "throttled"
  | "cooldown"
  | "exhausted";

export interface PoolPacing {
  verdict: PacingVerdict;
  reason: string;
  nextEligibleAt: string | null;
}

export interface FiveHourCapResult {
  reached: boolean;
  reason: string | null;
  nextEligibleAt: string | null;
}

export interface FiveHourPacingResult {
  advisory: boolean;
  suggestedDelayMs: number;
  nextEligibleAt: string | null;
}

export interface MonthlyBudgetResult {
  exhausted: boolean;
  reason: string | null;
  nextEligibleAt: string | null;
}

export interface SchedulerOptions {
  policies?: readonly PoolPolicy[];
  observations?: Record<string, PoolObservation>;
  observationSource?: PoolObservationSource;
  availableExecutors?: readonly string[];
  activeLeases?: number;
  billingGuard?: { enabled: boolean; allowGuardedPools?: boolean };
  resourceLimits?: Partial<ResourceGateConfig>;
  hostTelemetry?: HostTelemetry;
  nowMs?: number;
  maxParallel?: number;
  maxConcurrencyPerPool?: number;
  allowMutating?: boolean;
  requireObservations?: boolean;
}

export interface PoolDecision {
  pool: string;
  executor: string;
  verdict: string;
  admitted: boolean;
  reasons: string[];
  notes: string[];
  evidence: {
    remainingPct: number | null;
    resetAt: string | null;
    callsIn5hWindow: number;
    nextEligibleAt: string | null;
    suggestedDelayMs?: number;
  };
}

export interface Assignment {
  workloadId: string;
  pool: string;
  executor: string;
  verdict: string;
  suggestedDelayMs: number;
}

export interface SchedulerPlan {
  nowMs: string;
  gate: ResourceGateResult;
  parallel: number;
  decisions: PoolDecision[];
  assignments: Assignment[];
  deferred: Array<{ workloadId: string; reason: string; nextEligibleAt: string | null }>;
  escalation: "none";
}

export interface PoolCooldownState {
  pool: string;
  consecutiveFailures: number;
  cooldownUntil: string | null;
  callsIn5hWindow: number;
  oldestCallAtMs: number | null;
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const BASE_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 8 * 60_000;

export const DEFAULT_FREE_POOL_REGISTRY: readonly PoolPolicy[] = Object.freeze([
  { pool: "opencode-console-nvidia", executor: "opencode", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "opencode-console-openrouter", executor: "opencode", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "opencode-console-google", executor: "opencode", costTier: "daily", cadence: "daily", cap5h: null, dailyLimit: 100, quotaWindow: "day", billingGuard: false, limitKnown: true },
  { pool: "opencode-console-groq", executor: "opencode", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "opencode-vercel-ai-gateway", executor: "opencode", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "opencode-tidepool-free", executor: "opencode", costTier: "monthly", cadence: "monthly", cap5h: null, quotaWindow: "month", billingGuard: false, limitKnown: true },
  { pool: "cloudflare-workers-ai", executor: "cloudflare", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "vercel-ai-gateway", executor: "vercel", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "cline-free", executor: "cline", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "mistral-vibe", executor: "vibe", costTier: "monthly", cadence: "monthly", cap5h: null, quotaWindow: "month", billingGuard: false, limitKnown: true },
  { pool: "nous-hermes-free", executor: "hermes", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "kilo-gateway", executor: "kilo", costTier: "daily", cadence: "rate_limit_only", cap5h: null, billingGuard: false, limitKnown: false },
  { pool: "gemini-api-key", executor: "gemini-api", costTier: "daily", cadence: "daily", cap5h: null, dailyLimit: 50, quotaWindow: "day", resetTimeZone: "America/Los_Angeles", billingGuard: false, limitKnown: true },
]);

export const DEFAULT_RESOURCE_GATE_CONFIG: ResourceGateConfig = Object.freeze({
  maxConcurrentProcesses: 4,
  minFreeMemoryMb: 1536,
  maxLoadAvgRatio: 0.85,
  retryAfterMs: 30_000,
});

function validateResourceConfig(cfg: ResourceGateConfig): ResourceGateConfig {
  if (!Number.isInteger(cfg.maxConcurrentProcesses) || cfg.maxConcurrentProcesses < 1) {
    throw new RangeError(`maxConcurrentProcesses must be an integer >= 1, got ${cfg.maxConcurrentProcesses}`);
  }
  if (!Number.isFinite(cfg.minFreeMemoryMb) || cfg.minFreeMemoryMb < 0) {
    throw new RangeError(`minFreeMemoryMb must be >= 0, got ${cfg.minFreeMemoryMb}`);
  }
  if (!Number.isFinite(cfg.maxLoadAvgRatio) || cfg.maxLoadAvgRatio <= 0) {
    throw new RangeError(`maxLoadAvgRatio must be > 0, got ${cfg.maxLoadAvgRatio}`);
  }
  if (!Number.isFinite(cfg.retryAfterMs) || cfg.retryAfterMs < 0) {
    throw new RangeError(`retryAfterMs must be >= 0, got ${cfg.retryAfterMs}`);
  }
  return cfg;
}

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

export function evaluateResourceGate(
  telemetry: HostTelemetry,
  activeLeases = 0,
  overrides?: Partial<ResourceGateConfig>
): ResourceGateResult {
  const config = validateResourceConfig({
    ...DEFAULT_RESOURCE_GATE_CONFIG,
    ...overrides,
  });
  const notes: string[] = [];

  if (activeLeases >= config.maxConcurrentProcesses) {
    return {
      allowed: false,
      reason: "resource_gate_busy",
      retryAfterMs: config.retryAfterMs,
      notes,
      telemetry,
      config,
    };
  }

  if (telemetry.freeMemoryMb < config.minFreeMemoryMb) {
    return {
      allowed: false,
      reason: "resource_gate_low_memory",
      retryAfterMs: config.retryAfterMs,
      notes,
      telemetry,
      config,
    };
  }

  if (telemetry.platform === "win32" || telemetry.loadAvg1m === 0) {
    notes.push("load_unavailable");
  } else {
    const ratio = telemetry.loadAvg1m / Math.max(1, telemetry.cpuCount);
    if (ratio > config.maxLoadAvgRatio) {
      return {
        allowed: false,
        reason: "resource_gate_high_load",
        retryAfterMs: config.retryAfterMs,
        notes,
        telemetry,
        config,
      };
    }
  }

  return {
    allowed: true,
    reason: null,
    retryAfterMs: 0,
    notes,
    telemetry,
    config,
  };
}

export function resolveNextResetAt(
  cadence: PoolCadence,
  nowMs: number,
  timeZone = "UTC"
): string | null {
  if (cadence === "rate_limit_only") return null;
  if (cadence === "5h") return new Date(nowMs + FIVE_HOURS_MS).toISOString();

  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const partsOf = (ms: number) => {
    const map: Record<string, number> = {};
    for (const p of fmt.formatToParts(new Date(ms))) {
      if (p.type !== "literal") map[p.type] = Number(p.value);
    }
    return map;
  };

  const nowParts = partsOf(nowMs);
  // Compute target local midnight in UTC approximation then refine by offset
  const targetYear = cadence === "monthly" && nowParts.month === 12 ? nowParts.year + 1 : nowParts.year;
  const targetMonth = cadence === "monthly" ? (nowParts.month === 12 ? 1 : nowParts.month + 1) : nowParts.month;
  const targetDay = cadence === "monthly" ? 1 : nowParts.day + (cadence === "weekly" ? 7 : 1);

  const approxUtc = Date.UTC(targetYear, targetMonth - 1, targetDay, 0, 0, 0);
  const check = partsOf(approxUtc);
  const checkUtc = Date.UTC(check.year, check.month - 1, check.day, check.hour === 24 ? 0 : check.hour, check.minute, check.second);
  const offsetMs = checkUtc - approxUtc;
  return new Date(approxUtc - offsetMs).toISOString();
}

export function evaluateFiveHourCap(
  policy: PoolPolicy,
  obs: PoolObservation | null,
  nowMs: number
): FiveHourCapResult {
  if (policy.cap5h === null || !obs) {
    return { reached: false, reason: null, nextEligibleAt: null };
  }
  if (obs.callsIn5hWindow >= policy.cap5h) {
    const nextMs = obs.oldestCallAtMs ? obs.oldestCallAtMs + FIVE_HOURS_MS : nowMs + FIVE_HOURS_MS;
    return {
      reached: true,
      reason: "five_hour_cap_reached",
      nextEligibleAt: new Date(nextMs).toISOString(),
    };
  }
  return { reached: false, reason: null, nextEligibleAt: null };
}

export function evaluateFiveHourPacing(
  policy: PoolPolicy,
  obs: PoolObservation | null,
  nowMs: number
): FiveHourPacingResult {
  if (policy.cap5h !== null || !obs || obs.callsIn5hWindow <= 0) {
    return { advisory: false, suggestedDelayMs: 0, nextEligibleAt: null };
  }
  const softBudget = policy.softBudget5h ?? 8;
  if (obs.callsIn5hWindow >= softBudget) {
    const oldest = obs.oldestCallAtMs ?? nowMs;
    const remainingWindowMs = Math.max(1000, oldest + FIVE_HOURS_MS - nowMs);
    const suggestedDelayMs = Math.min(60_000, Math.ceil(remainingWindowMs / Math.max(1, softBudget)));
    return {
      advisory: true,
      suggestedDelayMs,
      nextEligibleAt: new Date(nowMs + suggestedDelayMs).toISOString(),
    };
  }
  return { advisory: false, suggestedDelayMs: 0, nextEligibleAt: null };
}

export function evaluateMonthlyDailyBudget(
  policy: PoolPolicy,
  obs: PoolObservation | null,
  nowMs: number
): MonthlyBudgetResult {
  if (policy.cadence !== "monthly" || !obs || obs.remainingPct === null) {
    return { exhausted: false, reason: null, nextEligibleAt: null };
  }
  if (obs.remainingPct <= 5) {
    const resetAt = obs.resetAt ?? resolveNextResetAt("monthly", nowMs, policy.resetTimeZone);
    return {
      exhausted: true,
      reason: "monthly_reserve_exhausted",
      nextEligibleAt: resetAt,
    };
  }
  return { exhausted: false, reason: null, nextEligibleAt: null };
}

export function evaluatePoolPacing(
  policy: PoolPolicy,
  obs: PoolObservation | null,
  nowMs: number
): PoolPacing {
  if (obs?.cooldownUntil) {
    const cdMs = Date.parse(obs.cooldownUntil);
    if (Number.isFinite(cdMs) && cdMs > nowMs) {
      return { verdict: "cooldown", reason: "pool_in_cooldown", nextEligibleAt: obs.cooldownUntil };
    }
  }

  if (policy.cadence === "rate_limit_only") {
    return { verdict: "rate_limit_only", reason: "rate_limit_only", nextEligibleAt: null };
  }

  const rawResetMs = obs?.resetAt ? Date.parse(obs.resetAt) : NaN;
  const resetPassed = Number.isFinite(rawResetMs) && rawResetMs <= nowMs;
  const effectiveRemaining = resetPassed ? 100 : (obs?.remainingPct ?? null);
  const effectiveResetAt =
    !resetPassed && obs?.resetAt
      ? obs.resetAt
      : resolveNextResetAt(policy.cadence, nowMs, policy.resetTimeZone);

  if (effectiveRemaining !== null && effectiveRemaining <= 0) {
    return { verdict: "exhausted", reason: "quota_exhausted", nextEligibleAt: effectiveResetAt };
  }

  const monthly = evaluateMonthlyDailyBudget(policy, resetPassed ? null : obs, nowMs);
  if (monthly.exhausted) {
    return { verdict: "exhausted", reason: monthly.reason!, nextEligibleAt: monthly.nextEligibleAt };
  }

  if (effectiveRemaining !== null && effectiveResetAt) {
    const resetMs = Date.parse(effectiveResetAt);
    const windowMs =
      policy.cadence === "5h"
        ? FIVE_HOURS_MS
        : policy.cadence === "daily"
          ? ONE_DAY_MS
          : policy.cadence === "weekly"
            ? 7 * ONE_DAY_MS
            : 30 * ONE_DAY_MS;
    const timeRemainingMs = Math.max(0, resetMs - nowMs);
    const timeRemainingRatio = timeRemainingMs / windowMs;
    if (timeRemainingRatio <= 0.2 && effectiveRemaining >= 30) {
      return { verdict: "boost", reason: "boost_near_reset", nextEligibleAt: null };
    }
  }

  return { verdict: "normal", reason: "within_budget", nextEligibleAt: null };
}

const VERDICT_PRIORITY: Record<string, number> = {
  boost: 0,
  normal: 1,
  rate_limit_only: 2,
  throttled: 3,
  cooldown: 4,
  exhausted: 5,
};

export function planQuotaFanout(
  workloads: readonly WorkloadSpec[],
  opts: SchedulerOptions = {}
): SchedulerPlan {
  const nowMs = opts.nowMs ?? Date.now();
  const policies = opts.policies ?? DEFAULT_FREE_POOL_REGISTRY;
  const activeLeases = opts.activeLeases ?? 0;
  const telemetry = opts.hostTelemetry ?? gatherHostTelemetry();
  const gate = evaluateResourceGate(telemetry, activeLeases, opts.resourceLimits);
  const billingGuardEnabled = opts.billingGuard?.enabled ?? true;
  const allowGuardedPools = opts.billingGuard?.allowGuardedPools ?? false;
  const requireObservations = opts.requireObservations ?? false;
  const allowMutating = opts.allowMutating ?? false;
  const availableExecutors = opts.availableExecutors ? new Set(opts.availableExecutors) : null;
  const maxConcurrencyPerPool = opts.maxConcurrencyPerPool ?? 1;

  const getObs = (pool: string): PoolObservation | null => {
    if (opts.observationSource) return opts.observationSource.getObservation(pool);
    return opts.observations?.[pool] ?? null;
  };

  const decisions: PoolDecision[] = [];
  const admittedPools: Array<{ policy: PoolPolicy; decision: PoolDecision; index: number; suggestedDelayMs: number }> = [];

  policies.forEach((policy, index) => {
    const rawObs = getObs(policy.pool);
    const obs =
      rawObs && typeof rawObs === "object"
        ? {
            ...rawObs,
            remainingPct:
              typeof rawObs.remainingPct === "number" && Number.isFinite(rawObs.remainingPct)
                ? rawObs.remainingPct
                : null,
          }
        : null;

    const reasons: string[] = [];
    const notes: string[] = [];

    if (billingGuardEnabled && policy.billingGuard && !allowGuardedPools) {
      reasons.push("billing_guard_excluded");
    }

    if (availableExecutors && !availableExecutors.has(policy.executor)) {
      reasons.push("executor_unavailable");
    }

    const cap5h = evaluateFiveHourCap(policy, obs, nowMs);
    if (cap5h.reached && cap5h.reason) {
      reasons.push(cap5h.reason);
    }

    const pacing = evaluatePoolPacing(policy, obs, nowMs);
    if (pacing.verdict === "cooldown" || pacing.verdict === "exhausted") {
      reasons.push(pacing.reason);
    }

    const fiveHourPacing = evaluateFiveHourPacing(policy, obs, nowMs);
    if (obs === null || obs.remainingPct === null) {
      notes.push("quota_unknown");
      if (requireObservations && policy.cadence !== "rate_limit_only") {
        reasons.push("observation_required");
      }
    }

    const admitted = reasons.length === 0;
    const nextEligibleAt = cap5h.nextEligibleAt ?? pacing.nextEligibleAt ?? fiveHourPacing.nextEligibleAt;
    const derivedResetAt = obs?.resetAt ?? resolveNextResetAt(policy.cadence, nowMs, policy.resetTimeZone);

    const decision: PoolDecision = {
      pool: policy.pool,
      executor: policy.executor,
      verdict: admitted ? pacing.verdict : reasons[0]!,
      admitted,
      reasons,
      notes,
      evidence: {
        remainingPct: obs?.remainingPct ?? null,
        resetAt: derivedResetAt,
        callsIn5hWindow: obs?.callsIn5hWindow ?? 0,
        nextEligibleAt,
        ...(fiveHourPacing.suggestedDelayMs > 0 ? { suggestedDelayMs: fiveHourPacing.suggestedDelayMs } : {}),
      },
    };
    decisions.push(decision);
    if (admitted) {
      admittedPools.push({ policy, decision, index, suggestedDelayMs: fiveHourPacing.suggestedDelayMs });
    }
  });

  // Deterministic ranking: verdict priority -> remainingPct desc -> canonical registry order
  admittedPools.sort((a, b) => {
    const va = VERDICT_PRIORITY[a.decision.verdict] ?? 99;
    const vb = VERDICT_PRIORITY[b.decision.verdict] ?? 99;
    if (va !== vb) return va - vb;
    const ra = a.decision.evidence.remainingPct ?? -1;
    const rb = b.decision.evidence.remainingPct ?? -1;
    if (ra !== rb) return rb - ra;
    return a.index - b.index;
  });

  const assignments: Assignment[] = [];
  const deferred: Array<{ workloadId: string; reason: string; nextEligibleAt: string | null }> = [];

  if (!gate.allowed) {
    const retryIso = new Date(nowMs + gate.retryAfterMs).toISOString();
    for (const w of workloads) {
      deferred.push({ workloadId: w.id, reason: gate.reason ?? "resource_gate_blocked", nextEligibleAt: retryIso });
    }
    return {
      nowMs: new Date(nowMs).toISOString(),
      gate,
      parallel: 0,
      decisions,
      assignments,
      deferred,
      escalation: "none",
    };
  }

  const gateSlots = Math.max(0, gate.config.maxConcurrentProcesses - activeLeases);
  const maxParallel = opts.maxParallel !== undefined ? Math.min(opts.maxParallel, gateSlots) : gateSlots;
  const poolUsage = new Map<string, number>();

  for (const workload of workloads) {
    if (!workload.readOnly && !allowMutating) {
      deferred.push({ workloadId: workload.id, reason: "mutating_workload_blocked", nextEligibleAt: null });
      continue;
    }

    if (assignments.length >= maxParallel) {
      deferred.push({ workloadId: workload.id, reason: "concurrency_limit_reached", nextEligibleAt: null });
      continue;
    }

    const maxRank = workload.maxCostTier ? COST_TIER_RANK[workload.maxCostTier] : Infinity;
    let tierBlocked = false;
    let chosen: (typeof admittedPools)[number] | null = null;

    for (const candidate of admittedPools) {
      const poolCap = candidate.policy.maxConcurrency ?? maxConcurrencyPerPool;
      const used = poolUsage.get(candidate.policy.pool) ?? 0;
      if (used >= poolCap) continue;

      if (COST_TIER_RANK[candidate.policy.costTier] > maxRank) {
        tierBlocked = true;
        continue;
      }

      if (workload.requiredCapabilities?.length) {
        const caps = new Set(candidate.policy.capabilities ?? []);
        if (!workload.requiredCapabilities.every((c) => caps.has(c))) continue;
      }

      chosen = candidate;
      break;
    }

    if (!chosen) {
      const earliestReset =
        decisions
          .map((d) => d.evidence.nextEligibleAt)
          .filter((x): x is string => Boolean(x))
          .sort()[0] ?? null;
      deferred.push({
        workloadId: workload.id,
        reason: tierBlocked ? "tier_escalation_blocked" : "no_eligible_pools",
        nextEligibleAt: earliestReset,
      });
      continue;
    }

    poolUsage.set(chosen.policy.pool, (poolUsage.get(chosen.policy.pool) ?? 0) + 1);
    assignments.push({
      workloadId: workload.id,
      pool: chosen.policy.pool,
      executor: chosen.policy.executor,
      verdict: chosen.decision.verdict,
      suggestedDelayMs: chosen.suggestedDelayMs,
    });
  }

  return {
    nowMs: new Date(nowMs).toISOString(),
    gate,
    parallel: assignments.length,
    decisions,
    assignments,
    deferred,
    escalation: "none",
  };
}

export function recordPoolOutcome(
  state: PoolCooldownState,
  outcome: { status: "ok" | "failed"; errorCode?: string },
  nowMs = Date.now()
): PoolCooldownState {
  const oldestCallAtMs = state.oldestCallAtMs ?? nowMs;
  const callsIn5hWindow = state.callsIn5hWindow + 1;

  if (outcome.status === "ok") {
    return {
      pool: state.pool,
      consecutiveFailures: 0,
      cooldownUntil: null,
      callsIn5hWindow,
      oldestCallAtMs,
    };
  }

  const nextFailures = state.consecutiveFailures + 1;
  const backoffMs = Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * Math.pow(2, nextFailures - 1));
  return {
    pool: state.pool,
    consecutiveFailures: nextFailures,
    cooldownUntil: new Date(nowMs + backoffMs).toISOString(),
    callsIn5hWindow,
    oldestCallAtMs,
  };
}
