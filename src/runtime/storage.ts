/**
 * Phase 2 Foundation — Persistent local Conversation & Runtime Store (`STRIDECTL-STORAGE-001`).
 *
 * Zero-dependency, Node 20+ cross-platform storage under `~/.stridectl/storage/`
 * (0700 dir, 0600 files on POSIX) with atomic temp+rename writes, schema versioning,
 * and SHA-256 integrity verification. Designed with SQLite-compatible interfaces so
 * a SQLite/PostgreSQL backend can drop in without breaking callers.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONVERSATION_STORE_SCHEMA_VERSION = "0.1.0";

export interface Conversation {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  metadata?: Record<string, unknown>;
}

export interface Message {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: string;
  thinkingEffortId?: string;
}

export interface ThinkingEffortRecord {
  id: string;
  conversationId: string;
  model: string;
  effortLevel: "off" | "low" | "medium" | "high" | "auto";
  costUsd: number;
  tokenCount: number;
  decidedAt: string;
}

export interface QuotaRecord {
  key: string;
  used: number;
  limit: number;
  resetAt: string | null;
  unit: "tokens" | "cost" | "requests";
  remainingPct?: number | null;
  cooldownUntil?: string | null;
  callsIn5hWindow?: number;
  oldestCallAtMs?: number | null;
  quotaWindow?: "day" | "week" | "month";
  source?: "ledger" | "provider" | "operator" | "default";
  observedAt?: string;
}

export interface ConversationStoreIntegrityResult {
  valid: boolean;
  schemaVersion: string;
  expectedSha256: string | null;
  actualSha256: string;
  errors: string[];
}

export function getStorageDir(homeDir = homedir()): string {
  return join(homeDir, ".stridectl", "storage");
}

const DATA_FILES = [
  "conversations.json",
  "messages.json",
  "session-meta.json",
  "thinking-effort.json",
  "quota-records.json",
] as const;

type DataFileName = (typeof DATA_FILES)[number];

const DEFAULT_DATA: Record<DataFileName, unknown> = {
  "conversations.json": [],
  "messages.json": [],
  "session-meta.json": {},
  "thinking-effort.json": [],
  "quota-records.json": {},
};

export class ConversationStore {
  public readonly schemaVersion = CONVERSATION_STORE_SCHEMA_VERSION;
  public readonly storageDir: string;

  constructor(homeDir = homedir()) {
    this.storageDir = getStorageDir(homeDir);
  }

  private filePath(name: string): string {
    return join(this.storageDir, name);
  }

  private async atomicWriteText(targetPath: string, content: string): Promise<void> {
    const tmp = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, targetPath);
    if (process.platform !== "win32") {
      await chmod(targetPath, 0o600);
    }
  }

  private async readJsonFile<T>(name: DataFileName): Promise<T> {
    try {
      const raw = await readFile(this.filePath(name), "utf8");
      return JSON.parse(raw) as T;
    } catch {
      return structuredClone(DEFAULT_DATA[name]) as T;
    }
  }

  private async computeDataSha256(): Promise<string> {
    const hash = createHash("sha256");
    for (const name of DATA_FILES) {
      let raw = "";
      try {
        raw = await readFile(this.filePath(name), "utf8");
      } catch {
        raw = `${JSON.stringify(DEFAULT_DATA[name], null, 2)}\n`;
      }
      hash.update(`${name}\n${raw}`);
    }
    return hash.digest("hex");
  }

  private async updateIntegrityDigest(): Promise<string> {
    const digest = await this.computeDataSha256();
    await this.atomicWriteText(this.filePath("_integrity.sha256"), `${digest}\n`);
    return digest;
  }

  private async writeJsonFile(name: DataFileName, value: unknown): Promise<void> {
    await this.ensureDir();
    await this.atomicWriteText(this.filePath(name), `${JSON.stringify(value, null, 2)}\n`);
    await this.updateIntegrityDigest();
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.storageDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(this.storageDir, 0o700);
    }
  }

  async init(): Promise<void> {
    await this.ensureDir();
    for (const name of DATA_FILES) {
      const target = this.filePath(name);
      try {
        await readFile(target, "utf8");
      } catch {
        await this.atomicWriteText(target, `${JSON.stringify(DEFAULT_DATA[name], null, 2)}\n`);
      }
    }
    const schemaPath = this.filePath("_schema-version.json");
    try {
      await readFile(schemaPath, "utf8");
    } catch {
      await this.atomicWriteText(schemaPath, `${JSON.stringify(this.schemaVersion)}\n`);
    }
    const integrityPath = this.filePath("_integrity.sha256");
    try {
      await readFile(integrityPath, "utf8");
    } catch {
      await this.updateIntegrityDigest();
    }
  }

  async checkIntegrity(): Promise<ConversationStoreIntegrityResult> {
    const errors: string[] = [];
    let schemaVersion = this.schemaVersion;
    try {
      schemaVersion = JSON.parse(await readFile(this.filePath("_schema-version.json"), "utf8")) as string;
    } catch {
      errors.push("missing_or_invalid_schema_version");
    }
    let expectedSha256: string | null = null;
    try {
      expectedSha256 = (await readFile(this.filePath("_integrity.sha256"), "utf8")).trim();
    } catch {
      errors.push("missing_integrity_digest");
    }
    const actualSha256 = await this.computeDataSha256();
    if (expectedSha256 !== null && expectedSha256 !== actualSha256) {
      errors.push("integrity_digest_mismatch");
    }
    return {
      valid: errors.length === 0,
      schemaVersion,
      expectedSha256,
      actualSha256,
      errors,
    };
  }

  // Conversations
  async getConversations(): Promise<Conversation[]> {
    return this.readJsonFile<Conversation[]>("conversations.json");
  }

  async getConversation(id: string): Promise<Conversation | null> {
    const all = await this.getConversations();
    return all.find((c) => c.id === id) ?? null;
  }

  async createConversation(id: string, metadata?: Partial<Conversation>): Promise<Conversation> {
    const all = await this.getConversations();
    const now = new Date().toISOString();
    const record: Conversation = {
      id,
      name: metadata?.name ?? id,
      createdAt: metadata?.createdAt ?? now,
      updatedAt: metadata?.updatedAt ?? now,
      messageCount: metadata?.messageCount ?? 0,
      ...(metadata?.metadata ? { metadata: metadata.metadata } : {}),
    };
    const next = [...all.filter((c) => c.id !== id), record];
    await this.writeJsonFile("conversations.json", next);
    return record;
  }

  async updateConversation(id: string, updates: Partial<Conversation>): Promise<Conversation> {
    const all = await this.getConversations();
    const existing = all.find((c) => c.id === id);
    if (!existing) throw new Error(`conversation_not_found:${id}`);
    const updated: Conversation = {
      ...existing,
      ...updates,
      id,
      updatedAt: new Date().toISOString(),
    };
    await this.writeJsonFile(
      "conversations.json",
      all.map((c) => (c.id === id ? updated : c))
    );
    return updated;
  }

  async deleteConversation(id: string): Promise<boolean> {
    const all = await this.getConversations();
    const next = all.filter((c) => c.id !== id);
    if (next.length === all.length) return false;
    await this.writeJsonFile("conversations.json", next);
    return true;
  }

  // Messages
  async getMessages(conversationId: string): Promise<Message[]> {
    const all = await this.readJsonFile<Message[]>("messages.json");
    return all.filter((m) => m.conversationId === conversationId);
  }

  async addMessage(conversationId: string, message: Message): Promise<Message> {
    const all = await this.readJsonFile<Message[]>("messages.json");
    const entry: Message = { ...message, conversationId };
    await this.writeJsonFile("messages.json", [...all, entry]);
    const conv = await this.getConversation(conversationId);
    if (conv) {
      await this.updateConversation(conversationId, { messageCount: conv.messageCount + 1 });
    }
    return entry;
  }

  // Session metadata
  async getSessionMeta(key: string): Promise<string | null> {
    const meta = await this.readJsonFile<Record<string, string>>("session-meta.json");
    return key in meta ? meta[key]! : null;
  }

  async setSessionMeta(key: string, value: string): Promise<void> {
    const meta = await this.readJsonFile<Record<string, string>>("session-meta.json");
    meta[key] = value;
    await this.writeJsonFile("session-meta.json", meta);
  }

  // Thinking-effort decisions
  async addThinkingEffort(record: ThinkingEffortRecord): Promise<ThinkingEffortRecord> {
    const all = await this.readJsonFile<ThinkingEffortRecord[]>("thinking-effort.json");
    await this.writeJsonFile("thinking-effort.json", [...all, record]);
    return record;
  }

  async getAllThinkingEffort(): Promise<ThinkingEffortRecord[]> {
    return this.readJsonFile<ThinkingEffortRecord[]>("thinking-effort.json");
  }

  // Quota records
  async setQuotaRecord(key: string, record: QuotaRecord): Promise<QuotaRecord> {
    const all = await this.readJsonFile<Record<string, QuotaRecord>>("quota-records.json");
    all[key] = { ...record, key };
    await this.writeJsonFile("quota-records.json", all);
    return all[key]!;
  }

  async getQuotaRecord(key: string): Promise<QuotaRecord | null> {
    const all = await this.readJsonFile<Record<string, QuotaRecord>>("quota-records.json");
    return key in all ? all[key]! : null;
  }

  async listQuotaRecords(): Promise<QuotaRecord[]> {
    const all = await this.readJsonFile<Record<string, QuotaRecord>>("quota-records.json");
    return Object.values(all);
  }

  async deleteQuotaRecord(key: string): Promise<boolean> {
    const all = await this.readJsonFile<Record<string, QuotaRecord>>("quota-records.json");
    if (!(key in all)) return false;
    delete all[key];
    await this.writeJsonFile("quota-records.json", all);
    return true;
  }
}
