/**
 * Co-CLI Stage 2 — Unified local session lifecycle manager.
 *
 * Stores normalized session metadata and aggregated telemetry under
 * `~/.stridectl/sessions/<sessionId>.json` (0700 dir, 0600 files).
 * Never stores provider credentials or raw secrets.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackendId } from "../adapters/contract.js";

export type SessionStatus = "running" | "completed" | "cancelled" | "failed";

export interface SessionTelemetrySummary {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface SessionRecord {
  sessionId: string;
  backendId: BackendId;
  workspace: string;
  status: SessionStatus;
  startedAt: string;
  endedAt: string | null;
  eventCount: number;
  telemetry: SessionTelemetrySummary;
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
  await writeFile(target, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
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
