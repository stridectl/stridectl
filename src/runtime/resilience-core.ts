/**
 * Pure retry/checkpoint algebra (STRIDECTL-RESILIENCE-CORE-001).
 *
 * Retry-policy merging, backoff-delay computation (randomness injected as a
 * value), checkpoint record shaping/cloning and checkpoint-file id planning.
 * Zero host I/O: the resilience adapter owns sleeping, randomness, the clock
 * and filesystem persistence.
 */

/**
 * Retry policy configuration.
 */
export interface RetryPolicy {
  /** Maximum number of attempts (including the first). Default: 3. */
  maxAttempts: number;
  /** Base delay in milliseconds before first retry. Default: 1000. */
  baseDelayMs: number;
  /** Maximum delay cap in milliseconds. Default: 30000. */
  maxDelayMs: number;
  /** Multiplier applied to delay after each attempt. Default: 2. */
  backoffFactor: number;
  /** Jitter factor (0–1) to add randomness to delay. Default: 0.1. */
  jitter: number;
  /**
   * Optional predicate to classify errors as retryable.
   * Return true to retry, false to fail immediately.
   * Default: retries on all errors.
   */
  retryable?: (err: unknown) => boolean;
}

/** Default retry policy values. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  backoffFactor: 2,
  jitter: 0.1,
  retryable: () => true,
};

/** Merge a partial policy over the defaults. */
export function mergeRetryPolicy(policy?: Partial<RetryPolicy>): RetryPolicy {
  return { ...DEFAULT_RETRY_POLICY, ...policy };
}

/**
 * Backoff delay for a failed attempt (1-indexed), with `random01` in [0, 1)
 * injected by the caller: exponential base capped at maxDelayMs, jittered by
 * ±(jitter fraction), clamped to [0, maxDelayMs].
 */
export function computeRetryDelay(policy: RetryPolicy, attempt: number, random01: number): number {
  const baseDelay = Math.min(
    policy.baseDelayMs * Math.pow(policy.backoffFactor, attempt - 1),
    policy.maxDelayMs
  );
  // Apply jitter: delay * (1 ± jitter)
  const jitterAmount = baseDelay * policy.jitter;
  const delay = baseDelay + (random01 * 2 - 1) * jitterAmount;
  return Math.max(0, Math.min(delay, policy.maxDelayMs));
}

/**
 * Checkpoint data structure for agent state persistence.
 */
export interface Checkpoint<T = unknown> {
  /** Unique checkpoint identifier. */
  id: string;
  /** Logical namespace (e.g., agentId, sessionId). */
  namespace: string;
  /** Step or phase identifier. */
  step: string;
  /** Arbitrary checkpoint payload. */
  data: T;
  /** ISO timestamp when checkpoint was created. */
  createdAt: string;
  /** ISO timestamp when checkpoint was last updated. */
  updatedAt: string;
  /** Optional metadata bag. */
  metadata?: Record<string, unknown>;
}

/**
 * Shape a checkpoint record: createdAt is preserved from an existing record
 * in the same namespace/id, otherwise it is the save timestamp.
 */
export function buildCheckpoint<T>(args: {
  namespace: string;
  id: string;
  step: string;
  data: T;
  metadata?: Record<string, unknown>;
  existingCreatedAt?: string | null;
  nowIso: string;
}): Checkpoint<T> {
  return {
    id: args.id,
    namespace: args.namespace,
    step: args.step,
    data: args.data,
    createdAt: args.existingCreatedAt ?? args.nowIso,
    updatedAt: args.nowIso,
    metadata: args.metadata,
  };
}

/** Deep copy of a checkpoint (data cloned via JSON, metadata shallow-copied). */
export function cloneCheckpoint<T>(cp: Checkpoint<T>): Checkpoint<T> {
  return {
    ...cp,
    data: JSON.parse(JSON.stringify(cp.data)),
    metadata: cp.metadata ? { ...cp.metadata } : undefined,
  };
}

/** Checkpoint ids for the `<id>.json` file names in a namespace directory. */
export function checkpointIdsFromFiles(files: string[]): string[] {
  return files
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -5));
}

/** File ids not already held in memory (the ones list() must load). */
export function missingCheckpointIds(memoryIds: Iterable<string>, files: string[]): string[] {
  const known = new Set(memoryIds);
  return checkpointIdsFromFiles(files).filter((id) => !known.has(id));
}

/** Parse a checkpoint file's JSON content; undefined on any parse failure. */
export function parseCheckpointFile<T = unknown>(content: string): Checkpoint<T> | undefined {
  try {
    return JSON.parse(content) as Checkpoint<T>;
  } catch {
    return undefined;
  }
}
