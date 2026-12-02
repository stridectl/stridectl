/**
 * STRIDECTL-QUOTA-ROTATION-001 — Slice 1
 *
 * Versioned, evidence-backed quota policy validation and deterministic
 * eligibility evaluation. This module is deliberately pure: it performs no
 * filesystem, process, network, clock, or provider operations.
 */

export type QuotaAmountUnit =
  | "tokens"
  | "requests"
  | "cost_usd"
  | "credits"
  | "compute_units";

export type QuotaPeriodUnit =
  | "seconds"
  | "minutes"
  | "hours"
  | "days"
  | "weeks"
  | "months";

export type QuotaAgeUnit = "seconds" | "minutes" | "hours" | "days";

export interface QuotaPolicyEvidence {
  source: "provider_documentation" | "operator_configuration";
  reference: string;
  verified_at: string;
}

export interface QuotaWindow {
  kind: "rolling" | "calendar" | "none";
  period: { value: number; unit: QuotaPeriodUnit } | null;
  scope: string;
  evidence: QuotaPolicyEvidence;
}

export type QuotaHardLimit =
  | {
      kind: "finite";
      value: number;
      unit: QuotaAmountUnit;
      dimension: string;
      scope: string;
      evidence: QuotaPolicyEvidence;
    }
  | {
      kind: "unlimited";
      dimension: string;
      scope: string;
      evidence: QuotaPolicyEvidence;
    };

export type QuotaReservePolicy =
  | { kind: "none"; evidence: QuotaPolicyEvidence }
  | {
      kind: "absolute";
      amount: number;
      unit: QuotaAmountUnit;
      evidence: QuotaPolicyEvidence;
    }
  | {
      kind: "fraction";
      fraction: number;
      evidence: QuotaPolicyEvidence;
    };

export interface QuotaObservationMaxAge {
  value: number;
  unit: QuotaAgeUnit;
  evidence: QuotaPolicyEvidence;
}

export type QuotaResetSource =
  | {
      kind: "provider_timestamp";
      provider: string;
      field: string;
      evidence: QuotaPolicyEvidence;
    }
  | {
      kind: "provider_reset_signal";
      provider: string;
      field: string;
      evidence: QuotaPolicyEvidence;
    }
  | { kind: "none"; evidence: QuotaPolicyEvidence };

export interface QuotaPolicyV1 {
  schema_version: 1;
  pool_id: string;
  quotaWindow: QuotaWindow;
  hardLimit: QuotaHardLimit;
  reservePolicy: QuotaReservePolicy;
  observationMaxAge: QuotaObservationMaxAge;
  unknownQuotaPolicy: "fail_closed";
  resetSource: QuotaResetSource;
}

export interface QuotaMeasure {
  value: number;
  unit: QuotaAmountUnit;
  scope: string;
}

export interface QuotaObservationV1 {
  pool_id: string;
  quota_dimension: string;
  source: "provider" | "operator" | "ledger";
  observed_at: string;
  remaining: QuotaMeasure | null;
  limit: QuotaMeasure | null;
  reset_at: string | null;
  /** Provenance for reset_at / reset signals; must match policy.resetSource. */
  reset_source: { provider: string; field: string } | null;
  quality: "valid" | "ambiguous" | "invalid";
}

export interface ValidationResult<T> {
  valid: boolean;
  value: T | null;
  errors: string[];
}

export interface QuotaEligibilityContext {
  /** Injected timestamp; the evaluator never reads the wall clock itself. */
  nowMs: number;
  /** Result of the caller's billing-safety gate. */
  billingAllowed: boolean;
  /** Whether the configured executor is available to the caller. */
  executorAvailable: boolean;
  /** Optional cooldown supplied by the caller's cooldown subsystem. */
  cooldownUntil?: string | null;
}

export interface QuotaEligibilityResult {
  eligible: boolean;
  reasons: string[];
  notes: string[];
  nextEligibleAt: string | null;
  evidence: {
    pool_id: string;
    observation_source: string | null;
    observed_at: string | null;
    reset_at: string | null;
    remaining: number | null;
    limit: number | null;
  };
}

const AMOUNT_UNITS = new Set<QuotaAmountUnit>([
  "tokens",
  "requests",
  "cost_usd",
  "credits",
  "compute_units",
]);
const PERIOD_UNITS = new Set<QuotaPeriodUnit>([
  "seconds",
  "minutes",
  "hours",
  "days",
  "weeks",
  "months",
]);
const AGE_UNITS = new Set<QuotaAgeUnit>(["seconds", "minutes", "hours", "days"]);
const AGE_UNIT_MS: Record<QuotaAgeUnit, number> = {
  seconds: 1_000,
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};
// Keep age conversion within the supported JavaScript Date millisecond range.
const MAX_OBSERVATION_AGE_MS = 8.64e15;
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  errors: string[]
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${path} contains unsupported field "${key}"`);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_TIMESTAMP.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function nonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validateEvidence(
  input: unknown,
  path: string,
  errors: string[]
): input is QuotaPolicyEvidence {
  if (!isRecord(input)) {
    errors.push(`${path} must be an object`);
    return false;
  }
  hasOnlyKeys(input, ["source", "reference", "verified_at"], path, errors);
  if (
    input.source !== "provider_documentation" &&
    input.source !== "operator_configuration"
  ) {
    errors.push(`${path}.source is unsupported`);
  }
  if (!isNonEmptyString(input.reference)) {
    errors.push(`${path}.reference must be a non-empty string`);
  }
  if (!isTimestamp(input.verified_at)) {
    errors.push(`${path}.verified_at must be an ISO-8601 timestamp with a timezone`);
  }
  return (
    (input.source === "provider_documentation" ||
      input.source === "operator_configuration") &&
    isNonEmptyString(input.reference) &&
    isTimestamp(input.verified_at)
  );
}

function validateWindow(
  input: unknown,
  hardLimitKind: unknown,
  errors: string[]
): input is QuotaWindow {
  const path = "quotaWindow";
  if (!isRecord(input)) {
    errors.push(`${path} must be an object`);
    return false;
  }
  hasOnlyKeys(input, ["kind", "period", "scope", "evidence"], path, errors);
  let valid = true;

  if (input.kind !== "rolling" && input.kind !== "calendar" && input.kind !== "none") {
    errors.push(`${path}.kind must be rolling, calendar, or none`);
    valid = false;
  }

  if (!isNonEmptyString(input.scope)) {
    errors.push(`${path}.scope must be a non-empty string`);
    valid = false;
  }

  if (input.kind === "none") {
    if (input.period !== null) {
      errors.push(`${path}.period must be null when kind is none`);
      valid = false;
    }
    if (hardLimitKind !== "unlimited") {
      errors.push(`${path}.kind none is only valid for an unlimited pool`);
      valid = false;
    }
  } else if (input.kind === "rolling" || input.kind === "calendar") {
    if (!isRecord(input.period)) {
      errors.push(`${path}.period must specify value and unit`);
      valid = false;
    } else {
      hasOnlyKeys(input.period, ["value", "unit"], `${path}.period`, errors);
      if (!positiveFinite(input.period.value)) {
        errors.push(`${path}.period.value must be a positive finite number`);
        valid = false;
      }
      if (
        typeof input.period.unit !== "string" ||
        !PERIOD_UNITS.has(input.period.unit as QuotaPeriodUnit)
      ) {
        errors.push(`${path}.period.unit is unsupported`);
        valid = false;
      }
    }
  }

  if (!validateEvidence(input.evidence, `${path}.evidence`, errors)) valid = false;
  return valid;
}

function validateHardLimit(input: unknown, errors: string[]): input is QuotaHardLimit {
  const path = "hardLimit";
  if (!isRecord(input)) {
    errors.push(`${path} must be an object`);
    return false;
  }

  if (input.kind === "finite") {
    hasOnlyKeys(
      input,
      ["kind", "value", "unit", "dimension", "scope", "evidence"],
      path,
      errors
    );
    let valid = true;
    if (!positiveFinite(input.value)) {
      errors.push(`${path}.value must be a positive finite number`);
      valid = false;
    }
    if (
      typeof input.unit !== "string" ||
      !AMOUNT_UNITS.has(input.unit as QuotaAmountUnit)
    ) {
      errors.push(`${path}.unit is unsupported`);
      valid = false;
    }
    if (!isNonEmptyString(input.dimension)) {
      errors.push(`${path}.dimension must be a non-empty string`);
      valid = false;
    }
    if (!isNonEmptyString(input.scope)) {
      errors.push(`${path}.scope must be a non-empty string`);
      valid = false;
    }
    if (!validateEvidence(input.evidence, `${path}.evidence`, errors)) valid = false;
    return valid;
  }

  if (input.kind === "unlimited") {
    hasOnlyKeys(input, ["kind", "dimension", "scope", "evidence"], path, errors);
    let valid = true;
    if (!isNonEmptyString(input.dimension)) {
      errors.push(`${path}.dimension must be a non-empty string`);
      valid = false;
    }
    if (!isNonEmptyString(input.scope)) {
      errors.push(`${path}.scope must be a non-empty string`);
      valid = false;
    }
    if (!validateEvidence(input.evidence, `${path}.evidence`, errors)) valid = false;
    return valid;
  }

  errors.push(`${path}.kind must be finite or unlimited`);
  return false;
}

function validateReservePolicy(
  input: unknown,
  hardLimit: unknown,
  errors: string[]
): input is QuotaReservePolicy {
  const path = "reservePolicy";
  if (!isRecord(input)) {
    errors.push(`${path} must be an object`);
    return false;
  }
  let valid = true;

  if (input.kind === "none") {
    hasOnlyKeys(input, ["kind", "evidence"], path, errors);
  } else if (input.kind === "absolute") {
    hasOnlyKeys(input, ["kind", "amount", "unit", "evidence"], path, errors);
    if (!positiveFinite(input.amount)) {
      errors.push(`${path}.amount must be a positive finite number`);
      valid = false;
    }
    if (
      typeof input.unit !== "string" ||
      !AMOUNT_UNITS.has(input.unit as QuotaAmountUnit)
    ) {
      errors.push(`${path}.unit is unsupported`);
      valid = false;
    }
    if (
      isRecord(hardLimit) &&
      hardLimit.kind === "finite" &&
      input.unit !== hardLimit.unit
    ) {
      errors.push(`${path}.unit must match hardLimit.unit`);
      valid = false;
    }
    if (isRecord(hardLimit) && hardLimit.kind === "unlimited") {
      errors.push(`${path}.absolute is invalid for an unlimited pool`);
      valid = false;
    }
  } else if (input.kind === "fraction") {
    hasOnlyKeys(input, ["kind", "fraction", "evidence"], path, errors);
    if (
      typeof input.fraction !== "number" ||
      !Number.isFinite(input.fraction) ||
      input.fraction <= 0 ||
      input.fraction >= 1
    ) {
      errors.push(`${path}.fraction must be greater than 0 and less than 1`);
      valid = false;
    }
    if (isRecord(hardLimit) && hardLimit.kind === "unlimited") {
      errors.push(`${path}.fraction is invalid for an unlimited pool`);
      valid = false;
    }
  } else {
    errors.push(`${path}.kind must be none, absolute, or fraction`);
    valid = false;
  }

  if (!validateEvidence(input.evidence, `${path}.evidence`, errors)) valid = false;
  return valid;
}

function validateObservationMaxAge(
  input: unknown,
  errors: string[]
): input is QuotaObservationMaxAge {
  const path = "observationMaxAge";
  if (!isRecord(input)) {
    errors.push(`${path} must be an object`);
    return false;
  }
  hasOnlyKeys(input, ["value", "unit", "evidence"], path, errors);
  let valid = true;
  if (!positiveFinite(input.value)) {
    errors.push(`${path}.value must be a positive finite number`);
    valid = false;
  }
  if (
    typeof input.unit !== "string" ||
    !AGE_UNITS.has(input.unit as QuotaAgeUnit)
  ) {
    errors.push(`${path}.unit is unsupported`);
    valid = false;
  } else if (positiveFinite(input.value)) {
    const milliseconds = input.value * AGE_UNIT_MS[input.unit as QuotaAgeUnit];
    if (
      !Number.isFinite(milliseconds) ||
      milliseconds <= 0 ||
      milliseconds > MAX_OBSERVATION_AGE_MS
    ) {
      errors.push(`${path} converted to milliseconds is outside the supported range`);
      valid = false;
    }
  }
  if (!validateEvidence(input.evidence, `${path}.evidence`, errors)) valid = false;
  return valid;
}

function validateResetSource(
  input: unknown,
  hardLimitKind: unknown,
  errors: string[]
): input is QuotaResetSource {
  const path = "resetSource";
  if (!isRecord(input)) {
    errors.push(`${path} must be an object`);
    return false;
  }
  if (input.kind === "none") {
    hasOnlyKeys(input, ["kind", "evidence"], path, errors);
    let valid = hardLimitKind === "unlimited";
    if (!valid) errors.push(`${path}.kind none is only valid for an unlimited pool`);
    if (!validateEvidence(input.evidence, `${path}.evidence`, errors)) valid = false;
    return valid;
  }
  if (input.kind === "provider_timestamp" || input.kind === "provider_reset_signal") {
    hasOnlyKeys(input, ["kind", "provider", "field", "evidence"], path, errors);
    let valid = true;
    if (!isNonEmptyString(input.provider)) {
      errors.push(`${path}.provider must be a non-empty string`);
      valid = false;
    }
    if (!isNonEmptyString(input.field)) {
      errors.push(`${path}.field must be a non-empty string`);
      valid = false;
    }
    if (!validateEvidence(input.evidence, `${path}.evidence`, errors)) valid = false;
    if (hardLimitKind === "unlimited") {
      errors.push(`${path} must be none for an unlimited pool`);
      valid = false;
    }
    return valid;
  }
  errors.push(`${path}.kind must be provider_timestamp, provider_reset_signal, or none`);
  return false;
}

/** Validate a policy record without applying defaults or performing I/O. */
export function validateQuotaPolicy(input: unknown): ValidationResult<QuotaPolicyV1> {
  const errors: string[] = [];
  if (!isRecord(input)) {
    return { valid: false, value: null, errors: ["policy must be an object"] };
  }

  hasOnlyKeys(
    input,
    [
      "schema_version",
      "pool_id",
      "quotaWindow",
      "hardLimit",
      "reservePolicy",
      "observationMaxAge",
      "unknownQuotaPolicy",
      "resetSource",
    ],
    "policy",
    errors
  );

  if (input.schema_version !== 1) {
    errors.push("schema_version must equal 1");
  }
  if (!isNonEmptyString(input.pool_id)) {
    errors.push("pool_id must be a non-empty stable identifier");
  }
  if (input.unknownQuotaPolicy !== "fail_closed") {
    errors.push('unknownQuotaPolicy must be "fail_closed"');
  }

  const hardLimitKind = isRecord(input.hardLimit) ? input.hardLimit.kind : undefined;
  validateWindow(input.quotaWindow, hardLimitKind, errors);
  validateHardLimit(input.hardLimit, errors);
  validateReservePolicy(input.reservePolicy, input.hardLimit, errors);
  validateObservationMaxAge(input.observationMaxAge, errors);
  validateResetSource(input.resetSource, hardLimitKind, errors);

  if (
    isRecord(input.quotaWindow) &&
    isRecord(input.hardLimit) &&
    isNonEmptyString(input.quotaWindow.scope) &&
    isNonEmptyString(input.hardLimit.scope) &&
    input.quotaWindow.scope !== input.hardLimit.scope
  ) {
    errors.push("quotaWindow.scope must match hardLimit.scope");
  }

  return errors.length === 0
    ? { valid: true, value: input as unknown as QuotaPolicyV1, errors: [] }
    : { valid: false, value: null, errors };
}

function validateMeasure(
  input: unknown,
  path: string,
  errors: string[]
): input is QuotaMeasure {
  if (!isRecord(input)) {
    errors.push(`${path} must be an object or null`);
    return false;
  }
  hasOnlyKeys(input, ["value", "unit", "scope"], path, errors);
  let valid = true;
  if (!nonNegativeFinite(input.value)) {
    errors.push(`${path}.value must be a non-negative finite number`);
    valid = false;
  }
  if (
    typeof input.unit !== "string" ||
    !AMOUNT_UNITS.has(input.unit as QuotaAmountUnit)
  ) {
    errors.push(`${path}.unit is unsupported`);
    valid = false;
  }
  if (!isNonEmptyString(input.scope)) {
    errors.push(`${path}.scope must be a non-empty string`);
    valid = false;
  }
  return valid;
}

/** Validate and bind an observation to its policy's pool, dimension, unit, and scope. */
export function validateQuotaObservation(
  input: unknown,
  policy: QuotaPolicyV1
): ValidationResult<QuotaObservationV1> {
  const errors: string[] = [];
  if (!isRecord(input)) {
    return { valid: false, value: null, errors: ["observation must be an object"] };
  }

  hasOnlyKeys(
    input,
    [
      "pool_id",
      "quota_dimension",
      "source",
      "observed_at",
      "remaining",
      "limit",
      "reset_at",
      "reset_source",
      "quality",
    ],
    "observation",
    errors
  );

  if (input.pool_id !== policy.pool_id) {
    errors.push("observation.pool_id does not match policy.pool_id");
  }
  if (input.quota_dimension !== policy.hardLimit.dimension) {
    errors.push("observation.quota_dimension does not match hardLimit.dimension");
  }
  if (input.source !== "provider" && input.source !== "operator" && input.source !== "ledger") {
    errors.push("observation.source is unsupported");
  }
  if (!isTimestamp(input.observed_at)) {
    errors.push("observation.observed_at must be an ISO-8601 timestamp with a timezone");
  }
  if (
    input.quality !== "valid" &&
    input.quality !== "ambiguous" &&
    input.quality !== "invalid"
  ) {
    errors.push("observation.quality is unsupported");
  }
  if (input.reset_at !== null && !isTimestamp(input.reset_at)) {
    errors.push("observation.reset_at must be null or an ISO-8601 timestamp with a timezone");
  }

  if (input.reset_source === null) {
    if (input.reset_at !== null) {
      errors.push("observation.reset_source is required when reset_at is present");
    }
  } else if (!isRecord(input.reset_source)) {
    errors.push("observation.reset_source must be an object or null");
  } else {
    hasOnlyKeys(input.reset_source, ["provider", "field"], "observation.reset_source", errors);
    if (!isNonEmptyString(input.reset_source.provider)) {
      errors.push("observation.reset_source.provider must be a non-empty string");
    }
    if (!isNonEmptyString(input.reset_source.field)) {
      errors.push("observation.reset_source.field must be a non-empty string");
    }
    if (input.source !== "provider") {
      errors.push("observation.reset_source requires observation.source=provider");
    }
    if (
      policy.resetSource.kind === "none" ||
      input.reset_source.provider !== policy.resetSource.provider ||
      input.reset_source.field !== policy.resetSource.field
    ) {
      errors.push("observation.reset_source does not match policy.resetSource");
    }
  }

  if (policy.hardLimit.kind === "unlimited" &&
    (input.reset_at !== null || input.reset_source !== null)) {
    errors.push("unlimited pools must not report quota reset metadata");
  }

  if (policy.hardLimit.kind === "finite") {
    if (input.remaining === null) {
      errors.push("observation.remaining is required for a finite-limit pool");
    } else if (validateMeasure(input.remaining, "observation.remaining", errors)) {
      const remaining = input.remaining as QuotaMeasure;
      if (remaining.unit !== policy.hardLimit.unit) {
        errors.push("observation.remaining.unit does not match hardLimit.unit");
      }
      if (remaining.scope !== policy.hardLimit.scope) {
        errors.push("observation.remaining.scope does not match hardLimit.scope");
      }
    }

    if (input.limit === null) {
      errors.push("observation.limit is required for a finite-limit pool");
    } else if (validateMeasure(input.limit, "observation.limit", errors)) {
      const limit = input.limit as QuotaMeasure;
      if (limit.unit !== policy.hardLimit.unit) {
        errors.push("observation.limit.unit does not match hardLimit.unit");
      }
      if (limit.scope !== policy.hardLimit.scope) {
        errors.push("observation.limit.scope does not match hardLimit.scope");
      }
      if (limit.value !== policy.hardLimit.value) {
        errors.push("observation.limit.value does not match the configured hardLimit");
      }
    }

    if (
      isRecord(input.remaining) &&
      nonNegativeFinite(input.remaining.value) &&
      input.remaining.value > policy.hardLimit.value
    ) {
      errors.push("observation.remaining.value exceeds hardLimit.value");
    }
  } else {
    if (input.remaining !== null || input.limit !== null) {
      errors.push("unlimited pools must use null remaining and limit measurements");
    }
  }

  return errors.length === 0
    ? { valid: true, value: input as unknown as QuotaObservationV1, errors: [] }
    : { valid: false, value: null, errors };
}

function ageLimitMs(policy: QuotaObservationMaxAge): number {
  return policy.value * AGE_UNIT_MS[policy.unit];
}

function isValidContext(context: QuotaEligibilityContext): boolean {
  return (
    isRecord(context) &&
    typeof context.nowMs === "number" &&
    Number.isFinite(context.nowMs) &&
    typeof context.billingAllowed === "boolean" &&
    typeof context.executorAvailable === "boolean" &&
    (context.cooldownUntil === undefined ||
      context.cooldownUntil === null ||
      isTimestamp(context.cooldownUntil))
  );
}

/**
 * Evaluate pool eligibility in deterministic order.
 *
 * The caller supplies billing/executor gates, cooldown state, observation, and
 * current time. Missing/stale/ambiguous quota evidence blocks finite pools.
 */
export function evaluateQuotaEligibility(
  policyInput: unknown,
  observationInput: unknown | null,
  context: QuotaEligibilityContext
): QuotaEligibilityResult {
  const reasons: string[] = [];
  const notes: string[] = [];
  let nextEligibleAt: string | null = null;
  const emptyEvidence = {
    pool_id: isRecord(policyInput) && typeof policyInput.pool_id === "string"
      ? policyInput.pool_id
      : "",
    observation_source: null,
    observed_at: null,
    reset_at: null,
    remaining: null,
    limit: null,
  };

  const policyResult = validateQuotaPolicy(policyInput);
  if (!policyResult.valid || !policyResult.value) {
    return {
      eligible: false,
      reasons: ["policy_invalid"],
      notes: policyResult.errors,
      nextEligibleAt: null,
      evidence: emptyEvidence,
    };
  }
  const policy = policyResult.value;

  if (!isValidContext(context)) {
    return {
      eligible: false,
      reasons: ["eligibility_context_invalid"],
      notes: ["nowMs, billingAllowed, executorAvailable, or cooldownUntil is invalid"],
      nextEligibleAt: null,
      evidence: { ...emptyEvidence, pool_id: policy.pool_id },
    };
  }

  if (!context.billingAllowed) reasons.push("billing_guard_excluded");
  if (!context.executorAvailable) reasons.push("executor_unavailable");

  if (context.cooldownUntil) {
    const cooldownMs = Date.parse(context.cooldownUntil);
    if (cooldownMs > context.nowMs) {
      reasons.push("pool_cooldown");
      nextEligibleAt = context.cooldownUntil;
    }
  }

  if (reasons.length > 0) {
    return {
      eligible: false,
      reasons,
      notes,
      nextEligibleAt,
      evidence: { ...emptyEvidence, pool_id: policy.pool_id },
    };
  }

  if (policy.hardLimit.kind === "unlimited") {
    if (observationInput !== null) {
      const observationResult = validateQuotaObservation(observationInput, policy);
      if (!observationResult.valid || !observationResult.value) {
        return {
          eligible: false,
          reasons: ["quota_observation_invalid"],
          notes: observationResult.errors,
          nextEligibleAt: null,
          evidence: { ...emptyEvidence, pool_id: policy.pool_id },
        };
      }
      const observation = observationResult.value;
      if (observation.quality !== "valid") {
        return {
          eligible: false,
          reasons: [observation.quality === "ambiguous"
            ? "quota_observation_ambiguous"
            : "quota_observation_invalid"],
          notes,
          nextEligibleAt: null,
          evidence: {
            pool_id: policy.pool_id,
            observation_source: observation.source,
            observed_at: observation.observed_at,
            reset_at: observation.reset_at,
            remaining: null,
            limit: null,
          },
        };
      }
      const observedAt = Date.parse(observation.observed_at);
      if (observedAt > context.nowMs) {
        return {
          eligible: false,
          reasons: ["quota_observation_from_future"],
          notes,
          nextEligibleAt: null,
          evidence: {
            pool_id: policy.pool_id,
            observation_source: observation.source,
            observed_at: observation.observed_at,
            reset_at: observation.reset_at,
            remaining: null,
            limit: null,
          },
        };
      }
      if (context.nowMs - observedAt > ageLimitMs(policy.observationMaxAge)) {
        return {
          eligible: false,
          reasons: ["quota_observation_stale"],
          notes,
          nextEligibleAt: null,
          evidence: {
            pool_id: policy.pool_id,
            observation_source: observation.source,
            observed_at: observation.observed_at,
            reset_at: observation.reset_at,
            remaining: null,
            limit: null,
          },
        };
      }
    }
    return {
      eligible: true,
      reasons: [],
      notes: ["verified_unlimited_pool"],
      nextEligibleAt: null,
      evidence: { ...emptyEvidence, pool_id: policy.pool_id },
    };
  }

  if (observationInput === null) {
    return {
      eligible: false,
      reasons: ["quota_observation_missing"],
      notes: ["unknownQuotaPolicy=fail_closed"],
      nextEligibleAt: null,
      evidence: { ...emptyEvidence, pool_id: policy.pool_id },
    };
  }

  const observationResult = validateQuotaObservation(observationInput, policy);
  if (!observationResult.valid || !observationResult.value) {
    return {
      eligible: false,
      reasons: ["quota_observation_invalid"],
      notes: observationResult.errors,
      nextEligibleAt: null,
      evidence: { ...emptyEvidence, pool_id: policy.pool_id },
    };
  }
  const observation = observationResult.value;
  const remaining = observation.remaining!.value;
  const limit = observation.limit!.value;
  const evidence = {
    pool_id: policy.pool_id,
    observation_source: observation.source,
    observed_at: observation.observed_at,
    reset_at: observation.reset_at,
    remaining,
    limit,
  };

  if (observation.quality !== "valid") {
    return {
      eligible: false,
      reasons: [observation.quality === "ambiguous"
        ? "quota_observation_ambiguous"
        : "quota_observation_invalid"],
      notes,
      nextEligibleAt: null,
      evidence,
    };
  }

  const observedAt = Date.parse(observation.observed_at);
  if (observedAt > context.nowMs) {
    return {
      eligible: false,
      reasons: ["quota_observation_from_future"],
      notes,
      nextEligibleAt: null,
      evidence,
    };
  }
  if (context.nowMs - observedAt > ageLimitMs(policy.observationMaxAge)) {
    return {
      eligible: false,
      reasons: ["quota_observation_stale"],
      notes,
      nextEligibleAt: null,
      evidence,
    };
  }

  if (
    remaining > 0 &&
    observation.reset_at &&
    Date.parse(observation.reset_at) <= context.nowMs &&
    observedAt < Date.parse(observation.reset_at)
  ) {
    return {
      eligible: false,
      reasons: ["quota_reset_observation_precedes_reset"],
      notes,
      nextEligibleAt: null,
      evidence,
    };
  }

  if (remaining === 0) {
    if (!observation.reset_at) {
      reasons.push("quota_exhausted_reset_unknown");
    } else if (Date.parse(observation.reset_at) > context.nowMs) {
      reasons.push("quota_exhausted");
      nextEligibleAt = observation.reset_at;
    } else {
      reasons.push("quota_exhausted_reset_unconfirmed");
      notes.push("A past reset timestamp is not proof that the provider reset quota; require a fresh positive observation.");
    }
  }

  if (policy.reservePolicy.kind === "absolute") {
    if (remaining <= policy.reservePolicy.amount) reasons.push("quota_reserve_reached");
  } else if (policy.reservePolicy.kind === "fraction") {
    const reserveAmount = policy.hardLimit.value * policy.reservePolicy.fraction;
    if (remaining <= reserveAmount) reasons.push("quota_reserve_reached");
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    notes,
    nextEligibleAt,
    evidence,
  };
}
