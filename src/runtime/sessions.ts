/**
 * Co-CLI Stage 2 & Stage 3 — Unified local session lifecycle manager.
 *
 * Stores normalized session metadata, aggregated telemetry, and unified
 * permission decisions under `~/.stridectl/sessions/<sessionId>.json`
 * (0700 dir, 0600 files). Supports orphan recovery for interrupted runs.
 * Never stores provider credentials or raw secrets.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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

function sessionFilePath(sessionId: string, homeDir = homedir()): string {
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(sessionId)) {
    throw new Error(`invalid_session_id:${sessionId}`);
  }
  return join(getSessionsDir(homeDir), `${sessionId}.json`);
}

export async function saveSessionRecord(
  record: SessionRecord,
  homeDir = homedir()
): Promise<string> {
  const dir = getSessionsDir(homeDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = sessionFilePath(record.sessionId, homeDir);
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(tmp, target);
  return target;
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
