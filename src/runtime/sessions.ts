/**
 * Co-CLI Stage 2 & Stage 3 — Unified local session lifecycle manager.
 *
 * Stores normalized session metadata, aggregated telemetry, and unified
 * permission decisions under `~/.stridectl/sessions/<sessionId>.json`
 * (0700 dir, 0600 files). Supports orphan recovery for interrupted runs.
 * Never stores provider credentials or raw secrets.
 */
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { BackendId } from "../adapters/contract.js";

export type SessionStatus =
  | "running"
  | "completed"
  | "cancelled"
  | "interrupted"
  | "failed";

export interface SessionTelemetrySummary {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface PermissionDecisionRecord {
  tool: string;
  decision: "once" | "always" | "reject";
  decidedAt: string;
}

export interface SessionRecord {
  sessionId: string;
  backendId: BackendId;
  workspace: string;
  status: SessionStatus;
  pid?: number | null;
  startedAt: string;
  endedAt: string | null;
  durationMs?: number;
  recoveryReason?: string;
  eventCount: number;
  telemetry: SessionTelemetrySummary;
  permissions?: PermissionDecisionRecord[];
}

export function getSessionsDir(homeDir = homedir()): string {
  return join(homeDir, ".stridectl", "sessions");
}

export function assertValidSessionId(sessionId: string): void {
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(sessionId)) {
    throw new Error(`invalid_session_id:${sessionId}`);
  }
}

function sessionFilePath(sessionId: string, homeDir = homedir()): string {
  assertValidSessionId(sessionId);
  return join(getSessionsDir(homeDir), `${sessionId}.json`);
}

// Serialize same-process writes to one session path. Windows does not reliably
// allow concurrent rename-over-existing operations, even when each writer uses
// a unique temporary file. The queue preserves atomic replacement without a
// delete-then-rename gap.
const sessionWriteQueues = new Map<string, Promise<void>>();

export async function saveSessionRecord(
  record: SessionRecord,
  homeDir = homedir()
): Promise<string> {
  const dir = getSessionsDir(homeDir);
  const target = sessionFilePath(record.sessionId, homeDir);
  const queueKey = resolve(target);
  const previous = sessionWriteQueues.get(queueKey) ?? Promise.resolve();
  let release!: () => void;
  const queued = new Promise<void>((resolveQueue) => {
    release = resolveQueue;
  });
  sessionWriteQueues.set(queueKey, queued);

  await previous;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = target + "." + process.pid + "." + randomUUID().slice(0, 8) + ".tmp";
    await writeFile(tmp, JSON.stringify(record, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmp, target);
    return target;
  } finally {
    release();
    if (sessionWriteQueues.get(queueKey) === queued) {
      sessionWriteQueues.delete(queueKey);
    }
  }
}

export async function getSessionRecord(
  sessionId: string,
  homeDir = homedir()
): Promise<SessionRecord | null> {
  try {
    const raw = await readFile(sessionFilePath(sessionId, homeDir), "utf8");
    return JSON.parse(raw) as SessionRecord;
  } catch {
    return null;
  }
}

export async function listSessionRecords(
  homeDir = homedir()
): Promise<SessionRecord[]> {
  const dir = getSessionsDir(homeDir);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const records: SessionRecord[] = [];
  for (const file of files.filter((f) => f.endsWith(".json")).sort()) {
    try {
      const raw = await readFile(join(dir, file), "utf8");
      records.push(JSON.parse(raw) as SessionRecord);
    } catch {
      // Skip unreadable/corrupt entries rather than crashing listing
    }
  }
  return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Scan sessions stuck in `running` whose PID is no longer alive and mark them
 * `interrupted` so operators can inspect or re-run cleanly.
 */
export async function recoverOrphanedSessions(
  homeDir = homedir(),
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive
): Promise<SessionRecord[]> {
  const records = await listSessionRecords(homeDir);
  const recovered: SessionRecord[] = [];
  const now = new Date().toISOString();

  for (const rec of records) {
    if (rec.status !== "running") continue;
    const alive = typeof rec.pid === "number" && rec.pid > 0 && isPidAlive(rec.pid);
    if (!alive) {
      const updated: SessionRecord = {
        ...rec,
        status: "interrupted",
        endedAt: now,
        recoveryReason: "process_exited_unexpectedly",
      };
      await saveSessionRecord(updated, homeDir);
      recovered.push(updated);
    }
  }
  return recovered;
}

/** Append a unified permission decision to a stored session record. */
export async function recordPermissionDecision(
  sessionId: string,
  decision: Omit<PermissionDecisionRecord, "decidedAt">,
  homeDir = homedir()
): Promise<SessionRecord> {
  const rec = await getSessionRecord(sessionId, homeDir);
  if (!rec) {
    throw new Error(`session_not_found:${sessionId}`);
  }
  const entry: PermissionDecisionRecord = {
    ...decision,
    decidedAt: new Date().toISOString(),
  };
  const updated: SessionRecord = {
    ...rec,
    permissions: [...(rec.permissions ?? []), entry],
  };
  await saveSessionRecord(updated, homeDir);
  return updated;
}

const RETENTION_UNITS_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};

/**
 * Parse a strict retention duration string (`<positive-int><d|h|m|s>`, e.g. `30d`, `12h`).
 * Rejects zero, negative, missing units, or non-numeric values.
 */
export function parseRetentionMs(spec: string): number {
  const trimmed = String(spec ?? "").trim();
  const match = /^(\d+)([dhms])$/i.exec(trimmed);
  if (!match) {
    throw new Error(`invalid_older_than:${trimmed}`);
  }
  const value = Number.parseInt(match[1]!, 10);
  const unit = match[2]!.toLowerCase();
  const multiplier = RETENTION_UNITS_MS[unit];
  if (!Number.isFinite(value) || value <= 0 || !multiplier) {
    throw new Error(`invalid_older_than:${trimmed}`);
  }
  return value * multiplier;
}

export function getPrunedSessionsDir(homeDir = homedir()): string {
  return join(getSessionsDir(homeDir), ".pruned");
}

export interface PruneSessionsOptions {
  olderThan?: string;
  dryRun?: boolean;
  homeDir?: string;
  nowMs?: number;
}

export interface PruneSkippedEntry {
  sessionId: string;
  reason: string;
}

export interface PruneErrorEntry {
  sessionId: string;
  error: string;
}

export interface PruneSessionsResult {
  dryRun: boolean;
  olderThan: string;
  cutoffIso: string;
  candidates: string[];
  archived: string[];
  skipped: PruneSkippedEntry[];
  recoveredTmp: string[];
  errors: PruneErrorEntry[];
}

function isContainedPath(targetRealPath: string, rootRealPath: string): boolean {
  return targetRealPath === rootRealPath || targetRealPath.startsWith(`${rootRealPath}${sep}`);
}

async function fileExistsLstat(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Archive completed sessions older than `olderThan` into `~/.stridectl/sessions/.pruned/`.
 * - Dry-run by default (`dryRun: true`).
 * - Never archives non-completed (`running`, `cancelled`, `interrupted`, `failed`) sessions.
 * - Excludes `*.tmp` files; verifies symlink containment via `lstat()` + `realpath()`.
 * - Atomic temp-write (`0600`) -> `rename()` -> JSON equality verification -> `unlink()` source.
 * - Idempotent on re-run and recovers stale `.pruned/*.tmp` files from interrupted runs.
 */
export async function pruneSessions(
  options: PruneSessionsOptions = {}
): Promise<PruneSessionsResult> {
  const olderThan = options.olderThan ?? "30d";
  const dryRun = options.dryRun ?? true;
  const homeDir = options.homeDir ?? homedir();
  const nowMs = options.nowMs ?? Date.now();

  const durationMs = parseRetentionMs(olderThan);
  const cutoffMs = nowMs - durationMs;
  const cutoffIso = new Date(cutoffMs).toISOString();

  const result: PruneSessionsResult = {
    dryRun,
    olderThan,
    cutoffIso,
    candidates: [],
    archived: [],
    skipped: [],
    recoveredTmp: [],
    errors: [],
  };

  const sessionsDir = getSessionsDir(homeDir);
  const prunedDir = getPrunedSessionsDir(homeDir);

  let entries: string[];
  try {
    entries = await readdir(sessionsDir);
  } catch {
    return result;
  }

  const realSessionsDir = await realpath(sessionsDir);

  // Crash-recovery for stale `.tmp` files inside `.pruned/` when applying.
  if (!dryRun && (await fileExistsLstat(prunedDir))) {
    try {
      const prunedEntries = await readdir(prunedDir);
      for (const file of prunedEntries.sort()) {
        const tmpMatch = /^([a-zA-Z0-9._-]{1,64})\.json\.\d+\.[a-f0-9-]+\.tmp$/.exec(file);
        if (!tmpMatch) continue;
        const sessionId = tmpMatch[1]!;
        const tmpPath = join(prunedDir, file);
        const tmpStat = await lstat(tmpPath);
        if (tmpStat.isSymbolicLink() || !tmpStat.isFile()) continue;

        const targetPath = join(prunedDir, `${sessionId}.json`);
        if (await fileExistsLstat(targetPath)) {
          await unlink(tmpPath);
          continue;
        }
        try {
          const rawTmp = await readFile(tmpPath, "utf8");
          const parsedTmp = JSON.parse(rawTmp) as SessionRecord;
          if (parsedTmp?.sessionId !== sessionId) continue;
          await rename(tmpPath, targetPath);
          await chmod(targetPath, 0o600);
          result.recoveredTmp.push(sessionId);

          const sourcePath = join(sessionsDir, `${sessionId}.json`);
          if (await fileExistsLstat(sourcePath)) {
            const rawSrc = await readFile(sourcePath, "utf8");
            if (JSON.stringify(JSON.parse(rawSrc)) === JSON.stringify(parsedTmp)) {
              await unlink(sourcePath);
            }
          }
        } catch {
          // Leave unreadable stale tmp untouched rather than destroying unknown data
        }
      }
    } catch {
      // Non-fatal if `.pruned/` is unreadable during recovery scan
    }
  }

  for (const file of entries.sort()) {
    if (file === ".pruned" || file.endsWith(".tmp") || !file.endsWith(".json")) {
      continue;
    }

    const candidatePath = join(sessionsDir, file);
    const fallbackId = file.replace(/\.json$/, "");

    let st;
    try {
      st = await lstat(candidatePath);
    } catch {
      continue;
    }

    if (st.isSymbolicLink()) {
      try {
        const targetReal = await realpath(candidatePath);
        if (!isContainedPath(targetReal, realSessionsDir)) {
          result.skipped.push({ sessionId: fallbackId, reason: "symlink_outside_sessions_dir" });
          continue;
        }
      } catch {
        result.skipped.push({ sessionId: fallbackId, reason: "symlink_outside_sessions_dir" });
        continue;
      }
    } else if (!st.isFile()) {
      continue;
    }

    let raw: string;
    let record: SessionRecord;
    try {
      raw = await readFile(candidatePath, "utf8");
      record = JSON.parse(raw) as SessionRecord;
    } catch {
      result.skipped.push({ sessionId: fallbackId, reason: "corrupt_json" });
      continue;
    }

    if (!record?.sessionId || !/^[a-zA-Z0-9._-]{1,64}$/.test(record.sessionId)) {
      result.skipped.push({ sessionId: fallbackId, reason: "invalid_session_id" });
      continue;
    }

    if (record.status !== "completed") {
      result.skipped.push({ sessionId: record.sessionId, reason: `status_${record.status}` });
      continue;
    }

    const refTime = record.endedAt ?? record.startedAt;
    const refMs = Date.parse(refTime);
    if (!Number.isFinite(refMs) || refMs >= cutoffMs) {
      result.skipped.push({ sessionId: record.sessionId, reason: "within_retention" });
      continue;
    }

    result.candidates.push(record.sessionId);

    if (dryRun) {
      continue;
    }

    try {
      await mkdir(prunedDir, { recursive: true, mode: 0o700 });
      await chmod(prunedDir, 0o700);

      const archivePath = join(prunedDir, `${record.sessionId}.json`);
      if (await fileExistsLstat(archivePath)) {
        result.skipped.push({ sessionId: record.sessionId, reason: "already_archived" });
        continue;
      }

      const tmpPath = join(
        prunedDir,
        `${record.sessionId}.json.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      );
      await writeFile(tmpPath, raw, { encoding: "utf8", mode: 0o600 });
      await rename(tmpPath, archivePath);
      await chmod(archivePath, 0o600);

      const verifiedRaw = await readFile(archivePath, "utf8");
      const verifiedParsed = JSON.parse(verifiedRaw) as SessionRecord;
      if (JSON.stringify(verifiedParsed) !== JSON.stringify(record)) {
        await unlink(archivePath);
        result.errors.push({
          sessionId: record.sessionId,
          error: "archive_verification_failed",
        });
        continue;
      }

      await unlink(candidatePath);
      result.archived.push(record.sessionId);
    } catch (err) {
      result.errors.push({
        sessionId: record.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}
