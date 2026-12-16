/**
 * Phase 3 Foundation — Project-Isolated Session Context Manager (`STRIDECTL-SESSION-CONTEXT-001`).
 *
 * Manages project-isolated session contexts (create, resume, reconstruct after restart,
 * expire, and archive via `pruneSessions`) backed by `sessions.ts` and `storage.ts`.
 * Uses logical `projectId` isolation so the flat `~/.stridectl/sessions/` layout remains
 * 100% compatible with `listSessionRecords` and `pruneSessions`.
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { BackendId } from "../adapters/contract.js";
import {
  getSessionRecord,
  listSessionRecords,
  pruneSessions,
  saveSessionRecord,
  type PruneSessionsOptions,
  type PruneSessionsResult,
  type SessionRecord,
  type SessionTelemetrySummary,
  assertValidSessionId,
} from "./sessions.js";
import { ConversationStore } from "./storage.js";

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
  telemetry: SessionTelemetrySummary;
  eventCount: number;
}

export interface ContextManagerOptions {
  homeDir?: string;
  defaultIdleTtlMs?: number;
  nowMs?: () => number;
}

function deriveProjectId(workspace: string): string {
  const cleaned = String(workspace || "default").trim();
  return cleaned || "default";
}

function projectStatusFromRecord(rec: SessionRecord, expiredMeta: string | null): ContextStatus {
  if (expiredMeta) return "expired";
  if (rec.status === "running") return "active";
  return "idle";
}

export class SessionContextManager {
  private readonly homeDir: string;
  private readonly defaultIdleTtlMs: number;
  private readonly nowMs: () => number;
  private readonly store: ConversationStore;

  constructor(options: ContextManagerOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.defaultIdleTtlMs = options.defaultIdleTtlMs ?? 24 * 60 * 60 * 1000;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.store = new ConversationStore(this.homeDir);
  }

  private async ensureStore(): Promise<void> {
    await this.store.init();
  }

  async createContext(
    workspace: string,
    backendId: BackendId,
    options: { sessionId?: string; projectId?: string } = {}
  ): Promise<SessionContext> {
    await this.ensureStore();
    const sessionId = options.sessionId ?? `ctx-${randomUUID().slice(0, 12)}`;
    // Validate before any conversation/meta write so invalid ids (e.g. an
    // mpw compositeKey passed as a sessionId) fail closed with no orphans.
    assertValidSessionId(sessionId);
    const projectId = options.projectId ?? deriveProjectId(workspace);
    const nowIso = new Date(this.nowMs()).toISOString();

    await this.store.createConversation(sessionId, {
      name: `${projectId}:${sessionId}`,
      createdAt: nowIso,
      updatedAt: nowIso,
      metadata: { projectId, workspace, backendId },
    });
    await this.store.setSessionMeta(`ctx:${sessionId}:projectId`, projectId);
    await this.store.setSessionMeta(`ctx:${sessionId}:lastActivityAt`, nowIso);

    const record: SessionRecord = {
      sessionId,
      backendId,
      workspace,
      status: "running",
      pid: process.pid,
      startedAt: nowIso,
      endedAt: null,
      eventCount: 0,
      telemetry: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    await saveSessionRecord(record, this.homeDir);

    return {
      sessionId,
      projectId,
      workspace,
      backendId,
      status: "active",
      conversationId: sessionId,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastActivityAt: nowIso,
      expiresAt: null,
      telemetry: record.telemetry,
      eventCount: 0,
    };
  }

  async getContext(sessionId: string): Promise<SessionContext | null> {
    await this.ensureStore();
    const rec = await getSessionRecord(sessionId, this.homeDir);
    if (!rec) return null;
    const conv = await this.store.getConversation(sessionId);
    const storedProjectId = await this.store.getSessionMeta(`ctx:${sessionId}:projectId`);
    const lastActivityAt = (await this.store.getSessionMeta(`ctx:${sessionId}:lastActivityAt`)) ?? rec.startedAt;
    const expiresAt = await this.store.getSessionMeta(`ctx:${sessionId}:expiresAt`);

    return {
      sessionId: rec.sessionId,
      projectId: storedProjectId ?? deriveProjectId(rec.workspace),
      workspace: rec.workspace,
      backendId: rec.backendId,
      status: projectStatusFromRecord(rec, expiresAt),
      conversationId: conv ? conv.id : null,
      createdAt: rec.startedAt,
      updatedAt: conv?.updatedAt ?? lastActivityAt,
      lastActivityAt,
      expiresAt,
      telemetry: rec.telemetry,
      eventCount: conv ? conv.messageCount : rec.eventCount,
    };
  }

  async resumeContext(sessionId: string): Promise<SessionContext> {
    const existing = await this.getContext(sessionId);
    if (!existing) throw new Error(`session_not_found:${sessionId}`);
    const nowIso = new Date(this.nowMs()).toISOString();
    await this.store.setSessionMeta(`ctx:${sessionId}:lastActivityAt`, nowIso);
    const rec = await getSessionRecord(sessionId, this.homeDir);
    if (rec && rec.status !== "running") {
      await saveSessionRecord({ ...rec, status: "running", endedAt: null, pid: process.pid }, this.homeDir);
    }
    return {
      ...existing,
      status: "active",
      updatedAt: nowIso,
      lastActivityAt: nowIso,
    };
  }

  async reconstructContext(sessionId: string): Promise<SessionContext> {
    await this.ensureStore();
    const rec = await getSessionRecord(sessionId, this.homeDir);
    if (!rec) throw new Error(`session_not_found:${sessionId}`);
    const conv = await this.store.getConversation(sessionId);
    const messages = conv ? await this.store.getMessages(conv.id) : [];
    const storedProjectId = await this.store.getSessionMeta(`ctx:${sessionId}:projectId`);
    const lastActivityAt = (await this.store.getSessionMeta(`ctx:${sessionId}:lastActivityAt`)) ?? rec.startedAt;
    const expiresAt = await this.store.getSessionMeta(`ctx:${sessionId}:expiresAt`);

    return {
      sessionId: rec.sessionId,
      projectId: storedProjectId ?? deriveProjectId(rec.workspace),
      workspace: rec.workspace,
      backendId: rec.backendId,
      status: "reconstructed",
      conversationId: conv ? conv.id : null,
      createdAt: rec.startedAt,
      updatedAt: conv?.updatedAt ?? lastActivityAt,
      lastActivityAt,
      expiresAt,
      telemetry: rec.telemetry,
      eventCount: conv ? messages.length : rec.eventCount,
    };
  }

  async expireContext(sessionId: string): Promise<SessionContext> {
    const existing = await this.getContext(sessionId);
    if (!existing) throw new Error(`session_not_found:${sessionId}`);
    const nowIso = new Date(this.nowMs()).toISOString();
    await this.store.setSessionMeta(`ctx:${sessionId}:expiresAt`, nowIso);
    const rec = await getSessionRecord(sessionId, this.homeDir);
    if (rec) {
      await saveSessionRecord({ ...rec, status: "completed", endedAt: nowIso }, this.homeDir);
    }
    return {
      ...existing,
      status: "expired",
      updatedAt: nowIso,
      expiresAt: nowIso,
    };
  }

  async listContexts(projectId?: string): Promise<SessionContext[]> {
    await this.ensureStore();
    const records = await listSessionRecords(this.homeDir);
    const contexts: SessionContext[] = [];
    for (const rec of records) {
      const ctx = await this.getContext(rec.sessionId);
      if (!ctx) continue;
      if (projectId && ctx.projectId !== projectId) continue;
      contexts.push(ctx);
    }
    return contexts;
  }

  async archiveExpiredContexts(
    options: Omit<PruneSessionsOptions, "homeDir"> = {}
  ): Promise<PruneSessionsResult> {
    return pruneSessions({
      ...options,
      homeDir: this.homeDir,
      nowMs: options.nowMs ?? this.nowMs(),
    });
  }
}

/**
 * Multi-Agent Headless Architecture — Shared Context Store (MAH-003).
 *
 * In-memory key-value store with optional TTL-based expiry.
 * Pure, additive module with zero external dependencies.
 */

export interface ContextStoreOptions {
  /** Optional injectable clock for deterministic TTL testing. Returns current time in milliseconds. */
  now?: () => number;
}

interface ContextEntry {
  value: unknown;
  expiresAt: number | null; // null = no expiry
}

/**
 * Shared context store for cross-agent memory with TTL support.
 * Thread-safe for single-threaded JS event loop; not designed for multi-process sharing.
 */
export class ContextStore {
  private readonly store = new Map<string, ContextEntry>();
  private readonly now: () => number;

  /**
   * Create a new ContextStore.
   * @param options - Optional configuration including injectable clock for testing.
   */
  constructor(options: ContextStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Store a value with optional TTL.
   * @param key - Non-empty string key
   * @param value - Any value to store
   * @param ttlMs - Optional time-to-live in milliseconds
   * @throws {Error} if key is empty or not a string
   */
  put(key: string, value: unknown, ttlMs?: number): void {
    if (!key || typeof key !== "string" || key.trim() === "") {
      throw new Error("invalid_key: key must be a non-empty string");
    }

    const now = this.now();
    const expiresAt = typeof ttlMs === "number" && ttlMs > 0 ? now + ttlMs : null;

    this.store.set(key, { value, expiresAt });
  }

  /**
   * Retrieve a value by key. Returns undefined and evicts if expired.
   * @param key - Key to retrieve
   * @returns The stored value, or undefined if not found or expired
   */
  get<T = unknown>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      return undefined;
    }

    const now = this.now();
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      this.store.delete(key);
      return undefined;
    }

    return entry.value as T;
  }

  /**
   * Delete a key from the store.
   * @param key - Key to delete
   * @returns true if key was found and deleted, false otherwise
   */
  delete(key: string): boolean {
    return this.store.delete(key);
  }

  /**
   * Check if a key exists and is not expired.
   * @param key - Key to check
   * @returns true if key exists and is not expired, false otherwise
   */
  has(key: string): boolean {
    const entry = this.store.get(key);
    if (!entry) {
      return false;
    }

    const now = this.now();
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      this.store.delete(key);
      return false;
    }

    return true;
  }

  /**
   * Get a snapshot of all non-expired key-value pairs.
   * @returns Object containing all valid (non-expired) entries
   */
  snapshot(): Record<string, unknown> {
    const now = this.now();
    const result: Record<string, unknown> = {};

    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAt === null || entry.expiresAt > now) {
        result[key] = entry.value;
      } else {
        // Clean up expired entry
        this.store.delete(key);
      }
    }

    return result;
  }

  /**
   * Clear all entries from the store.
   */
  clear(): void {
    this.store.clear();
  }

  /** Number of entries currently in the store (including expired but not yet evicted). */
  get size(): number {
    return this.store.size;
  }
}