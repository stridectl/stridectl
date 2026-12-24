/**
 * Pure session-context algebra (STRIDECTL-CONTEXT-CORE-001).
 *
 * Project-id derivation, status decisions, session-context/record shaping,
 * meta-key building and TTL expiry decisions over plain values. Zero host
 * I/O: the context adapter owns persistence, the clock and id generation.
 */

import type { BackendId } from "../adapters/contract.js";
import type { SessionRecord } from "./sessions.js";

export type ContextStatus = "active" | "idle" | "expired" | "archived" | "reconstructed";

export interface SessionContext {
  sessionId: string;
  projectId: string;
  workspace: string;
  backendId: BackendId;
  status: ContextStatus;
  conversationId: string | null;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  expiresAt: string | null;
  telemetry: SessionRecord["telemetry"];
  eventCount: number;
}

/** Logical project id for a workspace path ("default" when blank). */
export function deriveProjectId(workspace: string): string {
  const cleaned = String(workspace || "default").trim();
  return cleaned || "default";
}

/** Stored project id wins; otherwise derive from the record's workspace. */
export function resolveContextProjectId(storedProjectId: string | null, workspace: string): string {
  return storedProjectId ?? deriveProjectId(workspace);
}

export function projectStatusFromRecord(rec: SessionRecord, expiredMeta: string | null): ContextStatus {
  if (expiredMeta) return "expired";
  if (rec.status === "running") return "active";
  return "idle";
}

/** Meta key under which per-session context fields are stored. */
export function contextMetaKey(sessionId: string, field: "projectId" | "lastActivityAt" | "expiresAt"): string {
  return `ctx:${sessionId}:${field}`;
}

/** Initial session record persisted when a context is created. */
export function buildInitialSessionRecord(args: {
  sessionId: string;
  backendId: BackendId;
  workspace: string;
  pid: number;
  nowIso: string;
}): SessionRecord {
  return {
    sessionId: args.sessionId,
    backendId: args.backendId,
    workspace: args.workspace,
    status: "running",
    pid: args.pid,
    startedAt: args.nowIso,
    endedAt: null,
    eventCount: 0,
    telemetry: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  };
}

/** Context returned immediately after creation. */
export function buildCreatedContext(args: {
  sessionId: string;
  projectId: string;
  workspace: string;
  backendId: BackendId;
  nowIso: string;
  telemetry: SessionRecord["telemetry"];
}): SessionContext {
  return {
    sessionId: args.sessionId,
    projectId: args.projectId,
    workspace: args.workspace,
    backendId: args.backendId,
    status: "active",
    conversationId: args.sessionId,
    createdAt: args.nowIso,
    updatedAt: args.nowIso,
    lastActivityAt: args.nowIso,
    expiresAt: null,
    telemetry: args.telemetry,
    eventCount: 0,
  };
}

/**
 * Assemble a SessionContext from a persisted record plus conversation/meta
 * values. `status` and `eventCount` are caller decisions (get vs reconstruct).
 */
export function assembleSessionContext(args: {
  rec: SessionRecord;
  conversationId: string | null;
  conversationUpdatedAt: string | null;
  storedProjectId: string | null;
  lastActivityAt: string;
  expiresAt: string | null;
  status: ContextStatus;
  eventCount: number;
}): SessionContext {
  return {
    sessionId: args.rec.sessionId,
    projectId: resolveContextProjectId(args.storedProjectId, args.rec.workspace),
    workspace: args.rec.workspace,
    backendId: args.rec.backendId,
    status: args.status,
    conversationId: args.conversationId,
    createdAt: args.rec.startedAt,
    updatedAt: args.conversationUpdatedAt ?? args.lastActivityAt,
    lastActivityAt: args.lastActivityAt,
    expiresAt: args.expiresAt,
    telemetry: args.rec.telemetry,
    eventCount: args.eventCount,
  };
}

/** Whether a context survives a project filter (no filter keeps everything). */
export function contextMatchesProject(ctx: SessionContext, projectId?: string): boolean {
  return !projectId || ctx.projectId === projectId;
}

/**
 * TTL entry shape for the shared context store. `expiresAt` is null when no
 * positive numeric TTL was supplied.
 */
export interface ContextEntry {
  value: unknown;
  expiresAt: number | null;
}

/** Expiry instant for a put at `now` with an optional TTL. */
export function contextEntryExpiry(now: number, ttlMs?: number): number | null {
  return typeof ttlMs === "number" && ttlMs > 0 ? now + ttlMs : null;
}

/** Expiry decision for one entry at `now`: expired entries are evictable. */
export function evaluateContextEntry(entry: ContextEntry, now: number): { present: boolean; expired: boolean } {
  if (entry.expiresAt !== null && entry.expiresAt <= now) {
    return { present: false, expired: true };
  }
  return { present: true, expired: false };
}

/**
 * Split entries into the visible snapshot and the keys to evict at `now`.
 */
export function visibleContextEntries(
  entries: Iterable<readonly [string, ContextEntry]>,
  now: number,
): { snapshot: Record<string, unknown>; evictKeys: string[] } {
  const snapshot: Record<string, unknown> = {};
  const evictKeys: string[] = [];
  for (const [key, entry] of entries) {
    if (evaluateContextEntry(entry, now).present) {
      snapshot[key] = entry.value;
    } else {
      evictKeys.push(key);
    }
  }
  return { snapshot, evictKeys };
}
