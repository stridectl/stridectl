/**
 * STRIDECTL-QUOTA-ROTATION-001 — Slice 3
 *
 * Durable local scheduler claim journal and recoverable cursor snapshot.
 * The append-and-fsync CLAIM_COMMITTED record is the local claim
 * linearization point. This module never executes a backend or provider call.
 */
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import {
  evaluateQuotaEligibility,
  type QuotaEligibilityContext,
} from "./quota-policy.js";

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

export interface QuotaJournalOptions {
  /** Exact directory for this scheduler's state. Defaults below ~/.stridectl. */
  stateDir?: string;
  /** Maximum wait for another local scheduler writer. */
  lockTimeoutMs?: number;
  /** Poll interval while another writer holds the lock. */
  lockPollMs?: number;
}

export interface ClaimQuotaDispatchOptions extends QuotaJournalOptions {
  dispatchId: string;
  poolId: string;
  expectedGeneration: number;
  timestamp?: string;
  /** The strict v1 policy and observation used to validate this local claim. */
  quotaPolicy: unknown;
  quotaObservation: unknown | null;
  eligibilityContext: QuotaEligibilityContext;
}

export interface RecordQuotaDispatchOutcomeOptions extends QuotaJournalOptions {
  dispatchId: string;
  poolId: string;
  outcome: QuotaDispatchOutcome;
  timestamp?: string;
}

export interface QuotaCursorRecoveryResult {
  cursor: QuotaCursorV1;
  recovered: boolean;
  journalEventCount: number;
  dispatchOutcomes: Record<string, QuotaDispatchOutcome>;
}

export interface QuotaCursorInspectionResult {
  /** Latest cursor reconstructed from the authoritative journal. */
  cursor: QuotaCursorV1;
  snapshotGeneration: number | null;
  recoveryRequired: boolean;
  journalEventCount: number;
  dispatchOutcomes: Record<string, QuotaDispatchOutcome>;
}

export interface ClaimQuotaDispatchResult {
  committed: true;
  idempotent: boolean;
  claim: ClaimCommittedEventV1;
  cursor: QuotaCursorV1;
  priorOutcome: QuotaDispatchOutcome | null;
  recoveredBeforeCommit: boolean;
}

export interface RecordQuotaDispatchOutcomeResult {
  recorded: true;
  idempotent: boolean;
  event: DispatchOutcomeEventV1;
  currentOutcome: QuotaDispatchOutcome;
}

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

const CURSOR_FILE = "cursor.json";
const JOURNAL_FILE = "dispatch-journal.jsonl";
const LOCK_DIR = "scheduler.lock";

function isoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireIdentifier(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 256) {
    throw new QuotaJournalError("invalid_input", `${field} must be a non-empty string no longer than 256 characters`, {
      field,
    });
  }
}

function requireTimestamp(value: unknown, field: string): asserts value is string {
  if (!isoTimestamp(value)) {
    throw new QuotaJournalError("invalid_input", `${field} must be a timezone-qualified ISO-8601 timestamp`, {
      field,
    });
  }
}

function validateGeneration(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new QuotaJournalError("invalid_input", `${field} must be a non-negative safe integer`, {
      field,
    });
  }
}

export function getQuotaSchedulerStateDirectory(homeDir?: string): string {
  const home = homeDir ?? process.env.HOME ?? process.env.USERPROFILE;
  if (!home) {
    throw new QuotaJournalError("invalid_input", "Unable to resolve a home directory; provide stateDir explicitly");
  }
  return join(home, ".stridectl", "quota-scheduler");
}

function resolveStateDir(options: QuotaJournalOptions): string {
  const stateDir = options.stateDir ?? getQuotaSchedulerStateDirectory();
  if (typeof stateDir !== "string" || stateDir.trim() === "") {
    throw new QuotaJournalError("invalid_input", "stateDir must be a non-empty path");
  }
  return stateDir;
}

function defaultCursor(): QuotaCursorV1 {
  return {
    schema_version: 1,
    last_pool: null,
    generation: 0,
    last_dispatch_id: null,
    updated_at: null,
  };
}

function validateCursor(input: unknown): QuotaCursorV1 {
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

function validateJournalEvent(input: unknown, lineNumber: number): QuotaDispatchJournalEventV1 {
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

function requireIdentifierForJournal(
  value: unknown,
  field: string,
  fail: (message: string) => never
): void {
  if (typeof value !== "string" || value.trim() === "" || value.length > 256) {
    fail(`Journal ${field} is invalid`);
  }
}

interface ReplayState {
  cursor: QuotaCursorV1;
  claims: Map<string, ClaimCommittedEventV1>;
  outcomes: Map<string, QuotaDispatchOutcome>;
  history: Map<number, QuotaCursorV1>;
  eventCount: number;
}

async function replayJournal(stateDir: string): Promise<ReplayState> {
  const journalPath = join(stateDir, JOURNAL_FILE);
  let contents: string;
  try {
    contents = await readFile(journalPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const cursor = defaultCursor();
      return {
        cursor,
        claims: new Map(),
        outcomes: new Map(),
        history: new Map([[0, structuredClone(cursor)]]),
        eventCount: 0,
      };
    }
    throw error;
  }

  const cursor = defaultCursor();
  const claims = new Map<string, ClaimCommittedEventV1>();
  const outcomes = new Map<string, QuotaDispatchOutcome>();
  const history = new Map<number, QuotaCursorV1>([[0, structuredClone(cursor)]]);
  const lines = contents.split("\n");
  if (lines.at(-1) === "") lines.pop();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === "") {
      throw new QuotaJournalError("journal_corrupt", "Journal contains an empty interior line", {
        lineNumber: index + 1,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new QuotaJournalError("journal_corrupt", "Journal line is not valid JSON", {
        lineNumber: index + 1,
      });
    }
    const event = validateJournalEvent(parsed, index + 1);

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
      continue;
    }

    const claim = claims.get(event.dispatch_id);
    if (!claim || claim.pool_id !== event.pool_id) {
      throw new QuotaJournalError("journal_dispatch_conflict", "Outcome references an unknown dispatch or different pool", {
        dispatch_id: event.dispatch_id,
        pool_id: event.pool_id,
      });
    }
    const prior = outcomes.get(event.dispatch_id) ?? null;
    if (prior === event.outcome) continue;
    if (prior === "confirmed" || prior === "failed") {
      throw new QuotaJournalError("journal_dispatch_conflict", "A terminal dispatch outcome cannot be changed", {
        dispatch_id: event.dispatch_id,
        prior_outcome: prior,
        attempted_outcome: event.outcome,
      });
    }
    outcomes.set(event.dispatch_id, event.outcome);
  }

  return { cursor, claims, outcomes, history, eventCount: lines.length };
}

async function readCursorSnapshot(path: string): Promise<QuotaCursorV1 | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return validateCursor(JSON.parse(raw));
  } catch (error) {
    if (error instanceof QuotaJournalError && error.code === "cursor_schema_unsupported") throw error;
    if (error instanceof SyntaxError) return null; // Snapshot is rebuildable from the authoritative journal.
    throw error;
  }
}

async function ensureStateDirectory(stateDir: string): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(stateDir, 0o700);
  }
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function atomicWriteCursor(stateDir: string, cursor: QuotaCursorV1): Promise<void> {
  const target = join(stateDir, CURSOR_FILE);
  const temporary = join(stateDir, `.${CURSOR_FILE}.${process.pid}.${randomUUID()}.tmp`);
  const payload = `${JSON.stringify(cursor, null, 2)}\n`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(payload, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, target);
    await syncDirectory(stateDir);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function appendJournalEvent(
  stateDir: string,
  event: QuotaDispatchJournalEventV1
): Promise<void> {
  const path = join(stateDir, JOURNAL_FILE);
  const handle = await open(path, "a", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(event)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (process.platform !== "win32") await chmod(path, 0o600);
  await syncDirectory(stateDir);
}

interface LockOwner {
  pid: number;
  host: string;
  token: string;
  acquired_at: string;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function readLockOwner(lockPath: string): Promise<LockOwner | null> {
  try {
    const info = await lstat(lockPath);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new QuotaJournalError("lock_owner_unknown", "Scheduler lock path is not a regular directory");
    }
    const raw = await readFile(join(lockPath, "owner.json"), "utf8");
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) ||
      !Number.isSafeInteger(value.pid) ||
      (value.pid as number) < 1 ||
      typeof value.host !== "string" ||
      typeof value.token !== "string" ||
      !isoTimestamp(value.acquired_at)) {
      throw new QuotaJournalError("lock_owner_unknown", "Scheduler lock owner record is malformed");
    }
    return value as unknown as LockOwner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof QuotaJournalError) throw error;
    if (error instanceof SyntaxError) {
      throw new QuotaJournalError("lock_owner_unknown", "Scheduler lock owner record is invalid JSON");
    }
    throw error;
  }
}

async function acquireSchedulerLock(
  stateDir: string,
  options: QuotaJournalOptions
): Promise<() => Promise<void>> {
  const lockPath = join(stateDir, LOCK_DIR);
  const timeoutMs = options.lockTimeoutMs ?? 5_000;
  const pollMs = options.lockPollMs ?? 25;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 ||
    !Number.isFinite(pollMs) || pollMs < 1) {
    throw new QuotaJournalError("invalid_input", "lockTimeoutMs must be >= 0 and lockPollMs must be >= 1");
  }

  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  const owner: LockOwner = {
    pid: process.pid,
    host: hostname(),
    token,
    acquired_at: new Date().toISOString(),
  };

  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      const ownerHandle = await open(join(lockPath, "owner.json"), "wx", 0o600);
      try {
        await ownerHandle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
        await ownerHandle.sync();
      } finally {
        await ownerHandle.close();
      }
      await syncDirectory(lockPath);
      await syncDirectory(stateDir);
      return async () => {
        const existing = await readLockOwner(lockPath);
        if (existing?.token === token) {
          await rm(lockPath, { recursive: true, force: true });
          await syncDirectory(stateDir);
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        // Do not leave behind a partially created lock directory.
        await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }

    const existing = await readLockOwner(lockPath);
    if (existing && existing.host === hostname() && !processIsAlive(existing.pid)) {
      // A dead same-host owner is reclaimable. Rename first so only one waiter
      // can remove this exact stale lock directory.
      const tombstone = `${lockPath}.stale.${randomUUID()}`;
      try {
        await rename(lockPath, tombstone);
        await rm(tombstone, { recursive: true, force: true });
        await syncDirectory(stateDir);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" &&
          (error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
    }

    if (Date.now() >= deadline) {
      throw new QuotaJournalError("lock_timeout", "Timed out waiting for the quota scheduler lock", {
        lockPath,
        owner: existing,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function recoverCursorUnderLock(
  stateDir: string
): Promise<QuotaCursorRecoveryResult> {
  const replay = await replayJournal(stateDir);
  const cursorPath = join(stateDir, CURSOR_FILE);
  const snapshot = await readCursorSnapshot(cursorPath);
  let recovered = false;

  if (snapshot === null) {
    await atomicWriteCursor(stateDir, replay.cursor);
    recovered = true;
  } else {
    if (snapshot.generation > replay.cursor.generation) {
      throw new QuotaJournalError(
        "cursor_ahead_of_journal",
        "Cursor snapshot generation is ahead of the authoritative dispatch journal",
        { snapshot_generation: snapshot.generation, journal_generation: replay.cursor.generation }
      );
    }
    const journalAtSnapshotGeneration = replay.history.get(snapshot.generation);
    if (!journalAtSnapshotGeneration) {
      throw new QuotaJournalError("cursor_snapshot_conflict", "Cursor generation is not represented in journal history");
    }
    if (
      snapshot.last_pool !== journalAtSnapshotGeneration.last_pool ||
      snapshot.last_dispatch_id !== journalAtSnapshotGeneration.last_dispatch_id ||
      snapshot.updated_at !== journalAtSnapshotGeneration.updated_at
    ) {
      throw new QuotaJournalError(
        "cursor_snapshot_conflict",
        "Cursor snapshot conflicts with the journal at the same generation",
        { snapshot_generation: snapshot.generation }
      );
    }
    if (snapshot.generation < replay.cursor.generation) {
      await atomicWriteCursor(stateDir, replay.cursor);
      recovered = true;
    }
  }

  return {
    cursor: replay.cursor,
    recovered,
    journalEventCount: replay.eventCount,
    dispatchOutcomes: Object.fromEntries(replay.outcomes),
  };
}

/**
 * Read the authoritative cursor without repairing or creating any state files.
 * Used by quota plan so persisted rotation state can be consulted read-only.
 */
export async function inspectQuotaSchedulerCursor(
  options: QuotaJournalOptions = {}
): Promise<QuotaCursorInspectionResult> {
  const stateDir = resolveStateDir(options);
  // Claims append+fsync the journal before replacing the snapshot. Read the
  // snapshot first so a concurrent claim can only appear as a lagging snapshot
  // against the replayed journal, never as a transient snapshot-ahead failure.
  const snapshot = await readCursorSnapshot(join(stateDir, CURSOR_FILE));
  const replay = await replayJournal(stateDir);

  if (snapshot && snapshot.generation > replay.cursor.generation) {
    throw new QuotaJournalError(
      "cursor_ahead_of_journal",
      "Cursor snapshot generation is ahead of the authoritative dispatch journal",
      { snapshot_generation: snapshot.generation, journal_generation: replay.cursor.generation }
    );
  }

  if (snapshot) {
    const journalAtSnapshotGeneration = replay.history.get(snapshot.generation);
    if (!journalAtSnapshotGeneration ||
      snapshot.last_pool !== journalAtSnapshotGeneration.last_pool ||
      snapshot.last_dispatch_id !== journalAtSnapshotGeneration.last_dispatch_id ||
      snapshot.updated_at !== journalAtSnapshotGeneration.updated_at) {
      throw new QuotaJournalError(
        "cursor_snapshot_conflict",
        "Cursor snapshot conflicts with the authoritative journal",
        { snapshot_generation: snapshot.generation }
      );
    }
  }

  return {
    cursor: replay.cursor,
    snapshotGeneration: snapshot?.generation ?? null,
    recoveryRequired: snapshot === null || snapshot.generation < replay.cursor.generation,
    journalEventCount: replay.eventCount,
    dispatchOutcomes: Object.fromEntries(replay.outcomes),
  };
}

/** Recover the snapshot from the authoritative journal under the scheduler lock. */
export async function recoverQuotaSchedulerCursor(
  options: QuotaJournalOptions = {}
): Promise<QuotaCursorRecoveryResult> {
  const stateDir = resolveStateDir(options);
  await ensureStateDirectory(stateDir);
  const release = await acquireSchedulerLock(stateDir, options);
  try {
    return await recoverCursorUnderLock(stateDir);
  } finally {
    await release();
  }
}

/**
 * Commit a local scheduler claim. This does not execute a backend/provider.
 * The durable CLAIM_COMMITTED journal line is the local linearization point.
 */
export async function claimQuotaDispatch(
  options: ClaimQuotaDispatchOptions
): Promise<ClaimQuotaDispatchResult> {
  requireIdentifier(options.dispatchId, "dispatchId");
  requireIdentifier(options.poolId, "poolId");
  validateGeneration(options.expectedGeneration, "expectedGeneration");
  const timestamp = options.timestamp ?? new Date().toISOString();
  requireTimestamp(timestamp, "timestamp");

  const stateDir = resolveStateDir(options);
  await ensureStateDirectory(stateDir);
  const release = await acquireSchedulerLock(stateDir, options);
  try {
    const recovered = await recoverCursorUnderLock(stateDir);
    const replay = await replayJournal(stateDir);
    const existingClaim = replay.claims.get(options.dispatchId);

    if (existingClaim) {
      if (existingClaim.pool_id !== options.poolId) {
        throw new QuotaJournalError(
          "journal_dispatch_conflict",
          "Dispatch ID was already committed for a different pool",
          {
            dispatch_id: options.dispatchId,
            committed_pool_id: existingClaim.pool_id,
            requested_pool_id: options.poolId,
          }
        );
      }
      return {
        committed: true,
        idempotent: true,
        claim: existingClaim,
        cursor: recovered.cursor,
        priorOutcome: replay.outcomes.get(options.dispatchId) ?? null,
        recoveredBeforeCommit: recovered.recovered,
      };
    }

    if (
      !isRecord(options.quotaPolicy) ||
      options.quotaPolicy.pool_id !== options.poolId
    ) {
      throw new QuotaJournalError("invalid_input", "quotaPolicy.pool_id must match poolId");
    }
    const eligibility = evaluateQuotaEligibility(
      options.quotaPolicy,
      options.quotaObservation,
      options.eligibilityContext
    );
    if (!eligibility.eligible) {
      throw new QuotaJournalError(
        "pool_not_eligible",
        "Pool is not eligible for a new scheduler claim",
        {
          pool_id: options.poolId,
          reasons: eligibility.reasons,
          notes: eligibility.notes,
          next_eligible_at: eligibility.nextEligibleAt,
        }
      );
    }

    if (options.expectedGeneration !== recovered.cursor.generation) {
      throw new QuotaJournalError("stale_generation", "Expected cursor generation is stale", {
        expected_generation: options.expectedGeneration,
        current_generation: recovered.cursor.generation,
      });
    }
    if (recovered.cursor.generation >= Number.MAX_SAFE_INTEGER) {
      throw new QuotaJournalError("invalid_input", "Cursor generation is exhausted");
    }

    const event: ClaimCommittedEventV1 = {
      schema_version: 1,
      event: "CLAIM_COMMITTED",
      dispatch_id: options.dispatchId,
      pool_id: options.poolId,
      previous_generation: recovered.cursor.generation,
      next_generation: recovered.cursor.generation + 1,
      timestamp,
    };

    await appendJournalEvent(stateDir, event); // Durable local claim linearization point.

    const nextCursor: QuotaCursorV1 = {
      schema_version: 1,
      last_pool: event.pool_id,
      generation: event.next_generation,
      last_dispatch_id: event.dispatch_id,
      updated_at: event.timestamp,
    };
    try {
      await atomicWriteCursor(stateDir, nextCursor);
    } catch (error) {
      throw new QuotaJournalError(
        "durable_claim_cursor_write_failed",
        "Claim is committed in the journal, but cursor snapshot replacement failed; recovery is required",
        {
          dispatch_id: event.dispatch_id,
          pool_id: event.pool_id,
          generation: event.next_generation,
          cause: error instanceof Error ? error.message : String(error),
        }
      );
    }

    return {
      committed: true,
      idempotent: false,
      claim: event,
      cursor: nextCursor,
      priorOutcome: null,
      recoveredBeforeCommit: recovered.recovered,
    };
  } finally {
    await release();
  }
}

/** Record or reconcile an executor outcome without advancing the cursor. */
export async function recordQuotaDispatchOutcome(
  options: RecordQuotaDispatchOutcomeOptions
): Promise<RecordQuotaDispatchOutcomeResult> {
  requireIdentifier(options.dispatchId, "dispatchId");
  requireIdentifier(options.poolId, "poolId");
  if (
    options.outcome !== "confirmed" &&
    options.outcome !== "failed" &&
    options.outcome !== "unknown"
  ) {
    throw new QuotaJournalError("invalid_input", "outcome must be confirmed, failed, or unknown");
  }
  const timestamp = options.timestamp ?? new Date().toISOString();
  requireTimestamp(timestamp, "timestamp");

  const stateDir = resolveStateDir(options);
  await ensureStateDirectory(stateDir);
  const release = await acquireSchedulerLock(stateDir, options);
  try {
    await recoverCursorUnderLock(stateDir);
    const replay = await replayJournal(stateDir);
    const claim = replay.claims.get(options.dispatchId);
    if (!claim || claim.pool_id !== options.poolId) {
      throw new QuotaJournalError("dispatch_not_found", "No committed claim exists for this dispatch ID and pool", {
        dispatch_id: options.dispatchId,
        pool_id: options.poolId,
      });
    }

    const prior = replay.outcomes.get(options.dispatchId) ?? null;
    if (prior === options.outcome) {
      return {
        recorded: true,
        idempotent: true,
        event: {
          schema_version: 1,
          event: "DISPATCH_OUTCOME",
          dispatch_id: options.dispatchId,
          pool_id: options.poolId,
          outcome: options.outcome,
          timestamp,
        },
        currentOutcome: prior,
      };
    }
    if (prior === "confirmed" || prior === "failed") {
      throw new QuotaJournalError(
        "dispatch_outcome_conflict",
        "A terminal dispatch outcome cannot be changed",
        {
          dispatch_id: options.dispatchId,
          prior_outcome: prior,
          attempted_outcome: options.outcome,
        }
      );
    }

    const event: DispatchOutcomeEventV1 = {
      schema_version: 1,
      event: "DISPATCH_OUTCOME",
      dispatch_id: options.dispatchId,
      pool_id: options.poolId,
      outcome: options.outcome,
      timestamp,
    };
    await appendJournalEvent(stateDir, event);
    return {
      recorded: true,
      idempotent: false,
      event,
      currentOutcome: options.outcome,
    };
  } finally {
    await release();
  }
}
