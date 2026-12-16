/**
 * Phase 4 — Pure Quota-Aware Workload Scheduler (`STRIDECTL-QUOTA-SCHEDULER-001`).
 *
 * Strictly planning-only: no process spawning, no filesystem writes, no network calls,
 * and no ExecutionSupervisor coupling. All clocks, telemetry, and quota observations
 * are injectable for deterministic offline evaluation across Linux, macOS, and Windows.
 */
import os from "node:os";
import {
  evaluateQuotaEligibility,
  validateQuotaPolicy,
} from "./quota-policy.js";

export type PoolCadence = "5h" | "daily" | "weekly" | "monthly" | "rate_limit_only";
export interface PoolPolicy {
  pool: string;
  executor: string;
  cadence: PoolCadence;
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
  | "normal"
  | "rate_limit_only"
  | "cooldown"
  | "exhausted";

export interface PoolPacing {
  verdict: PacingVerdict;
  reason: string;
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
  /**
   * Supplying quotaPolicies enables strict v1 eligibility for the entire
   * candidate registry. Every pool must have a matching schema_version: 1
   * policy; missing or invalid policies fail closed.
   */
  quotaPolicies?: Readonly<Record<string, unknown>>;
  /** Preloaded, in-memory v1 observations keyed by stable pool ID. */
  quotaObservations?: Readonly<Record<string, unknown>>;
  /** Preloaded cooldown deadlines keyed by pool ID; strict mode never reads legacy observations. */
  cooldownStates?: Readonly<Record<string, string | null>>;
  lastPool?: string | null;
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
  lastPool: string | null;
  /** Present only when the scheduler rejected malformed configuration. */
  configurationErrors?: string[];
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

// Canonical pool ids (MM-NAMING-SYSTEM): renamed only where this binding
// is the canonical (pool, executor) binding. Distinct-binding legacy names
// stay (opencode-console-google, opencode-vercel-ai-gateway, cline-free,
// kilo-gateway) — see LEGACY_POOL_ALIASES for observation/policy lookups.
export const DEFAULT_FREE_POOL_REGISTRY: readonly PoolPolicy[] = Object.freeze([
  { pool: "nvidia-opencode", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "openrouter-opencode", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "opencode-console-google", executor: "opencode", cadence: "daily", dailyLimit: 100, quotaWindow: "day", billingGuard: false, limitKnown: true },
  { pool: "groq-opencode", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "opencode-vercel-ai-gateway", executor: "opencode", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "opencode-opencode", executor: "opencode", cadence: "monthly", quotaWindow: "month", billingGuard: false, limitKnown: true },
  { pool: "cloudflare-direct", executor: "cloudflare", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "vercel-direct", executor: "vercel", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "cline-free", executor: "cline", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "mistral-vibe", executor: "vibe", cadence: "monthly", quotaWindow: "month", billingGuard: false, limitKnown: true },
  { pool: "nous-hermes", executor: "hermes", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "kilo-gateway", executor: "kilo", cadence: "rate_limit_only", billingGuard: false, limitKnown: false },
  { pool: "gemini-api", executor: "gemini-api", cadence: "daily", dailyLimit: 50, quotaWindow: "day", resetTimeZone: "America/Los_Angeles", billingGuard: false, limitKnown: true },
]);

const LEGACY_POOL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "opencode-console-opencode": "opencode-opencode",
  // Deliberate divergences from the env contract (distinct bindings, do not
  // merge): vercel-ai-gateway here is executor=vercel (direct HTTP), hence
  // vercel-direct, not contract vercel-aider; kilo-gateway is executor=kilo,
  // not agents kilo-pi (executor=pi).
  "opencode-console-nvidia": "nvidia-opencode",
  "opencode-console-openrouter": "openrouter-opencode",
  "opencode-console-groq": "groq-opencode",
  "opencode-tidepool-free": "opencode-opencode",
  "cloudflare-workers-ai": "cloudflare-direct",
  "vercel-ai-gateway": "vercel-direct",
  "nous-hermes-free": "nous-hermes",
  "gemini-api-key": "gemini-api",
});

function poolLookupKeys(pool: string): string[] {
  return [pool, ...Object.keys(LEGACY_POOL_ALIASES).filter((k) => LEGACY_POOL_ALIASES[k] === pool)];
}

function lookupByPool<T>(record: Record<string, T> | undefined | null, pool: string): T | null {
  if (!record) return null;
  for (const key of poolLookupKeys(pool)) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return record[key] ?? null;
  }
  return null;
}

function hasPoolKey(record: Record<string, unknown> | undefined | null, pool: string): boolean {
  if (!record) return false;
  return poolLookupKeys(pool).some((key) => Object.prototype.hasOwnProperty.call(record, key));
}

function canonicalPoolId(id: string): string {
  return LEGACY_POOL_ALIASES[id] ?? id;
}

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

  const rawResetMs = obs?.resetAt ? Date.parse(obs.resetAt) : NaN;
  const resetPassed = Number.isFinite(rawResetMs) && rawResetMs <= nowMs;
  const remaining = resetPassed ? 100 : (obs?.remainingPct ?? null);
  if (remaining !== null && remaining <= 0) {
    const nextEligibleAt = !resetPassed
      ? (obs?.resetAt ?? resolveNextResetAt(policy.cadence, nowMs, policy.resetTimeZone))
      : null;
    return { verdict: "exhausted", reason: "quota_exhausted", nextEligibleAt };
  }

  return {
    verdict: policy.cadence === "rate_limit_only" ? "rate_limit_only" : "normal",
    reason: "provider_quota_available",
    nextEligibleAt: null,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function schedulerConfigurationErrors(opts: SchedulerOptions, policies: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(policies)) {
    errors.push("policies_must_be_array");
    return errors;
  }

  const seen = new Set<string>();
  for (const [index, candidate] of policies.entries()) {
    if (!isPlainRecord(candidate) || typeof candidate.pool !== "string" || candidate.pool.trim() === "") {
      errors.push(`policy_registry_entry_invalid:${index}`);
      continue;
    }
    if (seen.has(candidate.pool)) errors.push(`duplicate_registry_pool_id:${candidate.pool}`);
    seen.add(candidate.pool);

    // These fields are part of the registry contract, not optional defaults.
    // In particular, an absent billingGuard must never mean "unguarded".
    if (typeof candidate.executor !== "string" || candidate.executor.trim() === "") {
      errors.push(`pool_executor_invalid:${candidate.pool}`);
    }
    if (!["5h", "daily", "weekly", "monthly", "rate_limit_only"].includes(candidate.cadence as string)) {
      errors.push(`pool_cadence_invalid:${candidate.pool}`);
    }
    if (typeof candidate.billingGuard !== "boolean") {
      errors.push(`pool_billing_guard_invalid:${candidate.pool}`);
    }
    if (typeof candidate.limitKnown !== "boolean") {
      errors.push(`pool_limit_known_invalid:${candidate.pool}`);
    }
    if (candidate.maxConcurrency !== undefined &&
      (typeof candidate.maxConcurrency !== "number" ||
        !Number.isFinite(candidate.maxConcurrency) ||
        !Number.isInteger(candidate.maxConcurrency) ||
        candidate.maxConcurrency < 1)) {
      errors.push(`pool_max_concurrency_invalid:${candidate.pool}`);
    }
  }

  if (opts.maxParallel !== undefined &&
    (!Number.isFinite(opts.maxParallel) || !Number.isInteger(opts.maxParallel) || opts.maxParallel < 0)) {
    errors.push("max_parallel_invalid");
  }
  if (opts.maxConcurrencyPerPool !== undefined &&
    (!Number.isFinite(opts.maxConcurrencyPerPool) ||
      !Number.isInteger(opts.maxConcurrencyPerPool) ||
      opts.maxConcurrencyPerPool < 1)) {
    errors.push("max_concurrency_per_pool_invalid");
  }
  if (opts.activeLeases !== undefined &&
    (!Number.isFinite(opts.activeLeases) || !Number.isInteger(opts.activeLeases) || opts.activeLeases < 0)) {
    errors.push("active_leases_invalid");
  }
  if (opts.quotaPolicies !== undefined && !isPlainRecord(opts.quotaPolicies)) {
    errors.push("quota_policies_must_be_record");
  }
  if (opts.quotaObservations !== undefined && !isPlainRecord(opts.quotaObservations)) {
    errors.push("quota_observations_must_be_record");
  }
  if (opts.cooldownStates !== undefined) {
    if (!isPlainRecord(opts.cooldownStates)) {
      errors.push("cooldown_states_must_be_record");
    } else {
      for (const [pool, deadline] of Object.entries(opts.cooldownStates)) {
        if (deadline !== null && !isIsoTimestamp(deadline)) {
          errors.push(`cooldown_state_invalid:${pool}`);
        }
      }
    }
  }
  return [...new Set(errors)];
}

function invalidConfigurationPlan(
  workloads: readonly WorkloadSpec[],
  policies: readonly PoolPolicy[],
  telemetry: HostTelemetry,
  errors: string[],
  nowMs: number
): SchedulerPlan {
  const gate: ResourceGateResult = {
    allowed: false,
    reason: "scheduler_configuration_invalid",
    retryAfterMs: 0,
    notes: errors,
    telemetry,
    config: DEFAULT_RESOURCE_GATE_CONFIG,
  };
  return {
    nowMs: new Date(Number.isFinite(nowMs) ? nowMs : 0).toISOString(),
    gate,
    parallel: 0,
    decisions: policies.filter((policy) => policy && typeof policy.pool === "string").map((policy) => ({
      pool: policy.pool,
      executor: typeof policy.executor === "string" ? policy.executor : "",
      verdict: "scheduler_configuration_invalid",
      admitted: false,
      reasons: ["scheduler_configuration_invalid"],
      notes: errors,
      evidence: { remainingPct: null, resetAt: null, callsIn5hWindow: 0, nextEligibleAt: null },
    })),
    assignments: [],
    deferred: workloads.map((workload) => ({
      workloadId: workload?.id ?? "unknown",
      reason: "scheduler_configuration_invalid",
      nextEligibleAt: null,
    })),
    escalation: "none",
    lastPool: null,
    configurationErrors: errors,
  };
}

export function planQuotaFanout(
  workloads: readonly WorkloadSpec[],
  opts: SchedulerOptions = {}
): SchedulerPlan {
  const nowMs = opts.nowMs ?? Date.now();
  const policiesInput: unknown = opts.policies === undefined
    ? DEFAULT_FREE_POOL_REGISTRY
    : opts.policies;
  const policies = Array.isArray(policiesInput) ? policiesInput as readonly PoolPolicy[] : [];
  const telemetry = opts.hostTelemetry ?? gatherHostTelemetry();
  const configurationErrors = schedulerConfigurationErrors(opts, policiesInput);
  if (configurationErrors.length > 0) {
    return invalidConfigurationPlan(
      Array.isArray(workloads) ? workloads : [],
      policies,
      telemetry,
      configurationErrors,
      nowMs
    );
  }

  const activeLeases = opts.activeLeases ?? 0;
  const gate = evaluateResourceGate(telemetry, activeLeases, opts.resourceLimits);
  const billingGuardEnabled = opts.billingGuard?.enabled ?? true;
  const allowGuardedPools = opts.billingGuard?.allowGuardedPools ?? false;
  const requireObservations = opts.requireObservations ?? false;
  const allowMutating = opts.allowMutating ?? false;
  const availableExecutors = opts.availableExecutors ? new Set(opts.availableExecutors) : null;
  const maxConcurrencyPerPool = opts.maxConcurrencyPerPool ?? 1;
  const strictV1Mode = opts.quotaPolicies !== undefined;

  const getObs = (pool: string): PoolObservation | null => {
    if (opts.observationSource) {
      for (const key of poolLookupKeys(pool)) {
        const found = opts.observationSource.getObservation(key);
        if (found) return found;
      }
      return null;
    }
    return lookupByPool(opts.observations, pool);
  };

  const decisions: PoolDecision[] = [];
  const admittedPools: Array<{ policy: PoolPolicy; decision: PoolDecision; index: number }> = [];

  policies.forEach((policy, index) => {
    // Strict v1 mode consumes only explicit in-memory quotaObservations and
    // cooldownStates. It never calls the legacy observation source.
    const rawObs = strictV1Mode ? null : getObs(policy.pool);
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
    let admitted = false;
    let verdict = "quota_policy_missing";
    let decisionEvidence: PoolDecision["evidence"] = {
      remainingPct: null,
      resetAt: null,
      callsIn5hWindow: obs?.callsIn5hWindow ?? 0,
      nextEligibleAt: null,
    };

    if (opts.quotaPolicies !== undefined) {
      // Strict v1 mode: all registry candidates must have an explicit, matching
      // policy. A missing/invalid policy or quota observation fails closed.
      const hasPolicy = hasPoolKey(opts.quotaPolicies, policy.pool);
      const rawQuotaPolicy = hasPolicy ? lookupByPool(opts.quotaPolicies, policy.pool) : null;
      const validatedPolicy = hasPolicy ? validateQuotaPolicy(rawQuotaPolicy) : null;

      if (!hasPolicy) {
        reasons.push("quota_policy_missing");
        notes.push("strict_quota_policy_v1_enabled");
      } else if (!validatedPolicy?.valid || !validatedPolicy.value) {
        reasons.push("policy_invalid");
        notes.push(...(validatedPolicy?.errors ?? ["policy could not be validated"]));
      } else if (canonicalPoolId(validatedPolicy.value.pool_id) !== policy.pool) {
        reasons.push("quota_policy_pool_mismatch");
        notes.push(`policy.pool_id must match registry pool "${policy.pool}"`);
      } else {
        const eligibility = evaluateQuotaEligibility(
          validatedPolicy.value,
          lookupByPool(opts.quotaObservations, policy.pool),
          {
            nowMs,
            billingAllowed: !(
              billingGuardEnabled &&
              policy.billingGuard &&
              !allowGuardedPools
            ),
            executorAvailable:
              availableExecutors === null || availableExecutors.has(policy.executor),
            cooldownUntil: strictV1Mode
              ? lookupByPool(opts.cooldownStates, policy.pool)
              : obs?.cooldownUntil ?? null,
          }
        );

        reasons.push(...eligibility.reasons);
        notes.push(...eligibility.notes);
        admitted = eligibility.eligible;
        verdict = admitted
          ? validatedPolicy.value.hardLimit.kind === "unlimited"
            ? "rate_limit_only"
            : "normal"
          : reasons[0] ?? "quota_ineligible";

        const remaining = eligibility.evidence.remaining;
        const limit = eligibility.evidence.limit;
        decisionEvidence = {
          remainingPct:
            remaining !== null && limit !== null && limit > 0
              ? (remaining / limit) * 100
              : null,
          // Strict v1 mode never synthesizes a reset timestamp from local time.
          resetAt: eligibility.evidence.reset_at,
          callsIn5hWindow: obs?.callsIn5hWindow ?? 0,
          nextEligibleAt: eligibility.nextEligibleAt,
        };
      }

    } else {
      // Backward-compatible legacy path. Existing callers can migrate to strict
      // v1 mode by supplying a complete quotaPolicies map.
      if (billingGuardEnabled && policy.billingGuard && !allowGuardedPools) {
        reasons.push("billing_guard_excluded");
      }

      if (availableExecutors && !availableExecutors.has(policy.executor)) {
        reasons.push("executor_unavailable");
      }

      const pacing = evaluatePoolPacing(policy, obs, nowMs);
      if (pacing.verdict === "cooldown" || pacing.verdict === "exhausted") {
        reasons.push(pacing.reason);
      }

      if (obs === null || obs.remainingPct === null) {
        notes.push("quota_unknown");
        if (requireObservations && policy.cadence !== "rate_limit_only") {
          reasons.push("observation_required");
        }
      }

      admitted = reasons.length === 0;
      verdict = admitted ? pacing.verdict : reasons[0]!;
      decisionEvidence = {
        remainingPct: obs?.remainingPct ?? null,
        resetAt: obs?.resetAt ?? resolveNextResetAt(policy.cadence, nowMs, policy.resetTimeZone),
        callsIn5hWindow: obs?.callsIn5hWindow ?? 0,
        nextEligibleAt: pacing.nextEligibleAt,
      };
    }

    const decision: PoolDecision = {
      pool: policy.pool,
      executor: policy.executor,
      verdict,
      admitted,
      reasons,
      notes,
      evidence: decisionEvidence,
    };
    decisions.push(decision);
    if (admitted) {
      admittedPools.push({ policy, decision, index });
    }
  });

  // Keep registry order. The cursor below rotates after the last-used pool;
  // quota cadence labels never affect turn order.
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
      lastPool: opts.lastPool ?? null,
    };
  }

  const gateSlots = Math.max(0, gate.config.maxConcurrentProcesses - activeLeases);
  const maxParallel = opts.maxParallel !== undefined ? Math.min(opts.maxParallel, gateSlots) : gateSlots;
  const poolUsage = new Map<string, number>();
  let cursor = 0;
  if (opts.lastPool) {
    const lastRegistryIndex = policies.findIndex((policy) => policy.pool === opts.lastPool);
    if (lastRegistryIndex >= 0) {
      const nextIndex = admittedPools.findIndex((candidate) => candidate.index > lastRegistryIndex);
      cursor = nextIndex >= 0 ? nextIndex : 0;
    }
  }
  let lastPool = opts.lastPool ?? null;

  for (const workload of workloads) {
    if (!workload.readOnly && !allowMutating) {
      deferred.push({ workloadId: workload.id, reason: "mutating_workload_blocked", nextEligibleAt: null });
      continue;
    }

    if (assignments.length >= maxParallel) {
      deferred.push({ workloadId: workload.id, reason: "concurrency_limit_reached", nextEligibleAt: null });
      continue;
    }

    let chosen: (typeof admittedPools)[number] | null = null;
    let chosenIndex = -1;
    for (let offset = 0; offset < admittedPools.length; offset += 1) {
      const candidateIndex = (cursor + offset) % Math.max(1, admittedPools.length);
      const candidate = admittedPools[candidateIndex];
      if (!candidate) continue;
      const poolCap = candidate.policy.maxConcurrency ?? maxConcurrencyPerPool;
      const used = poolUsage.get(candidate.policy.pool) ?? 0;
      if (used >= poolCap) continue;

      if (workload.requiredCapabilities?.length) {
        const caps = new Set(candidate.policy.capabilities ?? []);
        if (!workload.requiredCapabilities.every((capability) => caps.has(capability))) continue;
      }

      chosen = candidate;
      chosenIndex = candidateIndex;
      break;
    }

    if (!chosen) {
      const earliestReset = decisions
        .map((decision) => decision.evidence.nextEligibleAt)
        .filter((value): value is string => Boolean(value))
        .sort()[0] ?? null;
      deferred.push({ workloadId: workload.id, reason: "no_eligible_pools", nextEligibleAt: earliestReset });
      continue;
    }

    poolUsage.set(chosen.policy.pool, (poolUsage.get(chosen.policy.pool) ?? 0) + 1);
    lastPool = chosen.policy.pool;
    cursor = (chosenIndex + 1) % admittedPools.length;
    assignments.push({
      workloadId: workload.id,
      pool: chosen.policy.pool,
      executor: chosen.policy.executor,
      verdict: chosen.decision.verdict,
      suggestedDelayMs: 0,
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
    lastPool,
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
