import { join } from "node:path";
/**
 * Pure quota-journal algebra (STRIDECTL-QUOTA-JOURNAL-CORE-001).
 *
 * Cursor/journal schema types, the typed journal error, and the validators for
 * cursor snapshots and journal events. Zero host I/O: the journal adapter owns
 * file access, locking and the clock.
 */

export interface QuotaCursorV1 {
  schema_version: 1;
  last_pool: string | null;
  generation: number;
  last_dispatch_id: string | null;
  updated_at: string | null;
}

export type QuotaDispatchOutcome = "confirmed" | "failed" | "unknown";

export interface ClaimCommittedEventV1 {
  schema_version: 1;
  event: "CLAIM_COMMITTED";
  dispatch_id: string;
  pool_id: string;
  previous_generation: number;
  next_generation: number;
  timestamp: string;
}

export interface DispatchOutcomeEventV1 {
  schema_version: 1;
  event: "DISPATCH_OUTCOME";
  dispatch_id: string;
  pool_id: string;
  outcome: QuotaDispatchOutcome;
  timestamp: string;
}

export type QuotaDispatchJournalEventV1 =
  | ClaimCommittedEventV1
  | DispatchOutcomeEventV1;

export type QuotaJournalErrorCode =
  | "invalid_input"
  | "lock_timeout"
  | "lock_owner_unknown"
  | "journal_corrupt"
  | "journal_schema_unsupported"
  | "journal_generation_mismatch"
  | "journal_dispatch_conflict"
  | "cursor_schema_unsupported"
  | "cursor_snapshot_invalid"
  | "cursor_ahead_of_journal"
  | "cursor_snapshot_conflict"
  | "stale_generation"
  | "pool_not_eligible"
  | "dispatch_not_found"
  | "dispatch_outcome_conflict"
  | "durable_claim_cursor_write_failed";

export class QuotaJournalError extends Error {
  readonly code: QuotaJournalErrorCode;
  readonly details: Record<string, unknown>;

  constructor(
    code: QuotaJournalErrorCode,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "QuotaJournalError";
    this.code = code;
    this.details = details;
  }
}

export function isoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function requireIdentifier(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 256) {
    throw new QuotaJournalError("invalid_input", `${field} must be a non-empty string no longer than 256 characters`, {
      field,
    });
  }
}

export function requireTimestamp(value: unknown, field: string): asserts value is string {
  if (!isoTimestamp(value)) {
    throw new QuotaJournalError("invalid_input", `${field} must be a timezone-qualified ISO-8601 timestamp`, {
      field,
    });
  }
}

export function validateGeneration(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new QuotaJournalError("invalid_input", `${field} must be a non-negative safe integer`, {
      field,
    });
  }
}

export function defaultCursor(): QuotaCursorV1 {
  return {
    schema_version: 1,
    last_pool: null,
    generation: 0,
    last_dispatch_id: null,
    updated_at: null,
  };
}

export function validateCursor(input: unknown): QuotaCursorV1 {
  if (!isRecord(input)) {
    throw new QuotaJournalError("cursor_snapshot_invalid", "Cursor snapshot must be a JSON object");
  }
  if (input.schema_version !== 1) {
    throw new QuotaJournalError(
      "cursor_schema_unsupported",
      "Cursor snapshot schema_version must equal 1",
      { schema_version: input.schema_version ?? null }
    );
  }
  validateGeneration(input.generation, "cursor.generation");
  if (input.last_pool !== null && (typeof input.last_pool !== "string" || input.last_pool.trim() === "")) {
    throw new QuotaJournalError("cursor_snapshot_invalid", "cursor.last_pool must be a non-empty string or null");
  }
  if (input.last_dispatch_id !== null &&
    (typeof input.last_dispatch_id !== "string" || input.last_dispatch_id.trim() === "")) {
    throw new QuotaJournalError("cursor_snapshot_invalid", "cursor.last_dispatch_id must be a non-empty string or null");
  }
  if (input.updated_at !== null && !isoTimestamp(input.updated_at)) {
    throw new QuotaJournalError("cursor_snapshot_invalid", "cursor.updated_at must be a timezone-qualified timestamp or null");
  }
  if (input.generation === 0 &&
    (input.last_pool !== null || input.last_dispatch_id !== null || input.updated_at !== null)) {
    throw new QuotaJournalError("cursor_snapshot_invalid", "generation 0 cursor must contain null dispatch fields");
  }
  if (input.generation > 0 &&
    (input.last_pool === null || input.last_dispatch_id === null || input.updated_at === null)) {
    throw new QuotaJournalError("cursor_snapshot_invalid", "committed cursor must contain pool, dispatch ID, and timestamp");
  }
  return input as unknown as QuotaCursorV1;
}

export function validateJournalEvent(input: unknown, lineNumber: number): QuotaDispatchJournalEventV1 {
  const fail = (message: string): never => {
    throw new QuotaJournalError("journal_corrupt", message, { lineNumber });
  };
  if (!isRecord(input)) return fail("Journal event must be a JSON object");
  if (input.schema_version !== 1) {
    throw new QuotaJournalError(
      "journal_schema_unsupported",
      "Journal event schema_version must equal 1",
      { lineNumber, schema_version: input.schema_version ?? null }
    );
  }
  requireIdentifierForJournal(input.dispatch_id, "dispatch_id", fail);
  requireIdentifierForJournal(input.pool_id, "pool_id", fail);
  if (!isoTimestamp(input.timestamp)) return fail("Journal timestamp is invalid");

  if (input.event === "CLAIM_COMMITTED") {
    if (
      !Number.isSafeInteger(input.previous_generation) ||
      (input.previous_generation as number) < 0 ||
      !Number.isSafeInteger(input.next_generation) ||
      input.next_generation !== (input.previous_generation as number) + 1
    ) {
      return fail("CLAIM_COMMITTED generations are invalid");
    }
    return input as unknown as ClaimCommittedEventV1;
  }
  if (input.event === "DISPATCH_OUTCOME") {
    if (
      input.outcome !== "confirmed" &&
      input.outcome !== "failed" &&
      input.outcome !== "unknown"
    ) {
      return fail("DISPATCH_OUTCOME outcome is invalid");
    }
    return input as unknown as DispatchOutcomeEventV1;
  }
  return fail("Journal event type is unsupported");
}

export function requireIdentifierForJournal(
  value: unknown,
  field: string,
  fail: (message: string) => never
): void {
  if (typeof value !== "string" || value.trim() === "" || value.length > 256) {
    fail(`Journal ${field} is invalid`);
  }
}


/** Accumulated journal replay state (maps are mutated by :func:`applyJournalEvent`). */
export interface ReplayState {
  cursor: QuotaCursorV1;
  claims: Map<string, ClaimCommittedEventV1>;
  outcomes: Map<string, QuotaDispatchOutcome>;
  history: Map<number, QuotaCursorV1>;
  eventCount: number;
}

/** Empty replay state: generation 0 cursor with its history snapshot. */
export function initialReplayState(): ReplayState {
  const cursor = defaultCursor();
  return {
    cursor,
    claims: new Map(),
    outcomes: new Map(),
    history: new Map([[0, structuredClone(cursor)]]),
    eventCount: 0,
  };
}

/**
 * Apply one validated journal event to the replay state.
 *
 * Mutates and returns ``state`` (matching the historical accumulation) and
 * throws :class:`QuotaJournalError` on dispatch conflicts or generation gaps.
 */
export function applyJournalEvent(
  state: ReplayState,
  event: QuotaDispatchJournalEventV1
): ReplayState {
  const { cursor, claims, outcomes, history } = state;
  if (event.event === "CLAIM_COMMITTED") {
    if (claims.has(event.dispatch_id)) {
      const previous = claims.get(event.dispatch_id)!;
      throw new QuotaJournalError("journal_dispatch_conflict", "Journal repeats a committed dispatch ID", {
        dispatch_id: event.dispatch_id,
        first_pool_id: previous.pool_id,
        repeated_pool_id: event.pool_id,
      });
    }
    if (event.previous_generation !== cursor.generation ||
      event.next_generation !== cursor.generation + 1) {
      throw new QuotaJournalError(
        "journal_generation_mismatch",
        "Journal claim generations are not a contiguous monotonic sequence",
        {
          dispatch_id: event.dispatch_id,
          expected_previous_generation: cursor.generation,
          actual_previous_generation: event.previous_generation,
          actual_next_generation: event.next_generation,
        }
      );
    }
    claims.set(event.dispatch_id, event);
    cursor.schema_version = 1;
    cursor.last_pool = event.pool_id;
    cursor.generation = event.next_generation;
    cursor.last_dispatch_id = event.dispatch_id;
    cursor.updated_at = event.timestamp;
    history.set(cursor.generation, structuredClone(cursor));
    return state;
  }

  const claim = claims.get(event.dispatch_id);
  if (!claim || claim.pool_id !== event.pool_id) {
    throw new QuotaJournalError("journal_dispatch_conflict", "Outcome references an unknown dispatch or different pool", {
      dispatch_id: event.dispatch_id,
      pool_id: event.pool_id,
    });
  }
  const prior = outcomes.get(event.dispatch_id) ?? null;
  if (prior === event.outcome) return state;
  if (prior === "confirmed" || prior === "failed") {
    throw new QuotaJournalError("journal_dispatch_conflict", "A terminal dispatch outcome cannot be changed", {
      dispatch_id: event.dispatch_id,
      prior_outcome: prior,
      attempted_outcome: event.outcome,
    });
  }
  outcomes.set(event.dispatch_id, event.outcome);
  return state;
}


/** Scheduler lock owner record (owner.json inside the lock directory). */
export interface LockOwner {
  pid: number;
  host: string;
  token: string;
  acquired_at: string;
}

/** Canonical quota-scheduler state directory for a resolved home directory. */
export function quotaSchedulerStateDirectory(home: string | undefined): string {
  if (!home) {
    throw new QuotaJournalError("invalid_input", "Unable to resolve a home directory; provide stateDir explicitly");
  }
  return join(home, ".stridectl", "quota-scheduler");
}

/** Validate a parsed lock owner record; malformed values fail closed. */
export function validateLockOwnerRecord(value: unknown): LockOwner {
  if (!isRecord(value) ||
    !Number.isSafeInteger(value.pid) ||
    (value.pid as number) < 1 ||
    typeof value.host !== "string" ||
    typeof value.token !== "string" ||
    !isoTimestamp(value.acquired_at)) {
    throw new QuotaJournalError("lock_owner_unknown", "Scheduler lock owner record is malformed");
  }
  return value as unknown as LockOwner;
}
