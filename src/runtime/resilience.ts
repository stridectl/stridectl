/**
 * Multi-Agent Headless Architecture — Retry & Checkpoint Framework (MAH-007).
 *
 * Provides:
 * - Configurable retry policies with exponential backoff and jitter.
 * - Checkpoint persistence for agent state recovery (in-memory + optional JSON file).
 */

import { homedir } from "node:os";
import { mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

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
const DEFAULT_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  backoffFactor: 2,
  jitter: 0.1,
  retryable: () => true,
};

/**
 * Sleep function type for testability.
 */
export type SleepFn = (ms: number) => Promise<void>;

/**
 * Default sleep implementation using setTimeout.
 */
export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute an async function with retry logic per the given policy.
 *
 * @param fn - Async function receiving the current attempt number (1-indexed).
 * @param policy - Partial retry policy; missing fields use defaults.
 * @param sleepFn - Optional sleep function (for testing; defaults to setTimeout).
 * @returns The resolved value from the successful attempt.
 * @throws The last error if all attempts exhausted or a non-retryable error occurs.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  policy?: Partial<RetryPolicy>,
  sleepFn: SleepFn = defaultSleep
): Promise<T> {
  const mergedPolicy: RetryPolicy = { ...DEFAULT_POLICY, ...policy };
  let lastError: unknown;

  for (let attempt = 1; attempt <= mergedPolicy.maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;

      // Check if error is retryable
      if (!mergedPolicy.retryable!(err)) {
        throw err;
      }

      // If this was the last attempt, don't sleep; just throw
      if (attempt === mergedPolicy.maxAttempts) {
        break;
      }

      // Calculate delay with exponential backoff
      const baseDelay = Math.min(
        mergedPolicy.baseDelayMs * Math.pow(mergedPolicy.backoffFactor, attempt - 1),
        mergedPolicy.maxDelayMs
      );

      // Apply jitter: delay * (1 ± jitter)
      const jitterAmount = baseDelay * mergedPolicy.jitter;
      const delay = baseDelay + (Math.random() * 2 - 1) * jitterAmount;
      const clampedDelay = Math.max(0, Math.min(delay, mergedPolicy.maxDelayMs));

      await sleepFn(clampedDelay);
    }
  }

  throw lastError;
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
 * Checkpoint manager with in-memory storage and optional JSON file persistence.
 */
export class CheckpointManager {
  private readonly memory = new Map<string, Map<string, Checkpoint>>();
  private readonly persistDir?: string;

  /**
   * Create a new CheckpointManager.
   * @param persistDir - Optional directory for JSON file persistence.
   *   If provided, checkpoints are also written to `<persistDir>/<namespace>/<id>.json`.
   */
  constructor(persistDir?: string) {
    this.persistDir = persistDir ? resolve(persistDir) : undefined;
  }

  /**
   * Generate the filesystem path for a checkpoint.
   */
  private getFilePath(namespace: string, id: string): string | null {
    if (!this.persistDir) return null;
    return join(this.persistDir, namespace, `${id}.json`);
  }

  /**
   * Ensure the namespace directory exists.
   */
  private async ensureNamespaceDir(namespace: string): Promise<void> {
    if (!this.persistDir) return;
    const dir = join(this.persistDir, namespace);
    await mkdir(dir, { recursive: true });
  }

  /**
   * Save a checkpoint.
   * @param namespace - Logical namespace (e.g., agentId).
   * @param id - Unique checkpoint ID within the namespace.
   * @param step - Step or phase identifier.
   * @param data - Arbitrary payload to persist.
   * @param metadata - Optional metadata bag.
   * @returns The saved checkpoint.
   */
  async save<T>(
    namespace: string,
    id: string,
    step: string,
    data: T,
    metadata?: Record<string, unknown>
  ): Promise<Checkpoint<T>> {
    const now = new Date().toISOString();
    let existing = this.memory.get(namespace)?.get(id);
    const createdAt = existing?.createdAt ?? now;

    const checkpoint: Checkpoint<T> = {
      id,
      namespace,
      step,
      data,
      createdAt,
      updatedAt: now,
      metadata,
    };

    // Update in-memory store
    if (!this.memory.has(namespace)) {
      this.memory.set(namespace, new Map());
    }
    this.memory.get(namespace)!.set(id, checkpoint);

    // Persist to file if configured
    const filePath = this.getFilePath(namespace, id);
    if (filePath) {
      await this.ensureNamespaceDir(namespace);
      await writeFile(filePath, JSON.stringify(checkpoint, null, 2), "utf8");
    }

    return checkpoint;
  }

  /**
   * Load a checkpoint by namespace and ID.
   * Checks in-memory first, then falls back to filesystem if persistence is enabled.
   * @returns The checkpoint, or undefined if not found.
   */
  async load<T>(namespace: string, id: string): Promise<Checkpoint<T> | undefined> {
    // Check in-memory first
    const mem = this.memory.get(namespace)?.get(id);
    if (mem) return mem as Checkpoint<T>;

    // Fall back to filesystem
    const filePath = this.getFilePath(namespace, id);
    if (!filePath) return undefined;

    try {
      const content = await readFile(filePath, "utf8");
      const checkpoint = JSON.parse(content) as Checkpoint<T>;
      // Cache in memory
      if (!this.memory.has(namespace)) {
        this.memory.set(namespace, new Map());
      }
      this.memory.get(namespace)!.set(id, checkpoint);
      return checkpoint;
    } catch {
      return undefined;
    }
  }

  /**
   * Delete a checkpoint from both memory and filesystem.
   * @returns true if checkpoint existed and was deleted, false if not found.
   */
  async delete(namespace: string, id: string): Promise<boolean> {
    const memDeleted = this.memory.get(namespace)?.delete(id) ?? false;

    const filePath = this.getFilePath(namespace, id);
    let fileDeleted = false;
    if (filePath) {
      try {
        await rm(filePath);
        fileDeleted = true;
      } catch {
        // File may not exist; ignore
      }
    }

    // Clean up empty namespace map
    const nsMap = this.memory.get(namespace);
    if (nsMap?.size === 0) {
      this.memory.delete(namespace);
    }

    return memDeleted || fileDeleted;
  }

  /**
   * List all checkpoints in a namespace, or all namespaces if omitted.
   * @param namespace - Optional namespace to filter by.
   * @returns Array of checkpoints (deep copies, safe to mutate).
   */
  async list(namespace?: string): Promise<Checkpoint[]> {
    const results: Checkpoint[] = [];

    if (namespace) {
      const nsMap = this.memory.get(namespace);
      if (nsMap) {
        for (const cp of nsMap.values()) {
          results.push(this.cloneCheckpoint(cp));
        }
      }
      // Also check filesystem for any not in memory
      if (this.persistDir) {
        const dir = join(this.persistDir, namespace);
        try {
          const files = await readdir(dir);
          for (const file of files) {
            if (file.endsWith(".json")) {
              const id = file.slice(0, -5);
              if (!this.memory.get(namespace)?.has(id)) {
                const cp = await this.load(namespace, id);
                if (cp) results.push(cp);
              }
            }
          }
        } catch {
          // Directory may not exist
        }
      }
    } else {
      // All namespaces
      for (const [ns, nsMap] of this.memory.entries()) {
        for (const cp of nsMap.values()) {
          results.push(this.cloneCheckpoint(cp));
        }
      }
      if (this.persistDir) {
        try {
          const namespaces = await readdir(this.persistDir);
          for (const ns of namespaces) {
            const dir = join(this.persistDir, ns);
            try {
              const files = await readdir(dir);
              for (const file of files) {
                if (file.endsWith(".json")) {
                  const id = file.slice(0, -5);
                  if (!this.memory.get(ns)?.has(id)) {
                    const cp = await this.load(ns, id);
                    if (cp) results.push(cp);
                  }
                }
              }
            } catch {
              // Not a directory or unreadable
            }
          }
        } catch {
          // Persist dir may not exist
        }
      }
    }

    return results;
  }

  /**
   * Clear all checkpoints in a namespace, or all namespaces if omitted.
   * Removes from both memory and filesystem.
   */
  async clear(namespace?: string): Promise<void> {
    if (namespace) {
      this.memory.delete(namespace);
      if (this.persistDir) {
        const dir = join(this.persistDir, namespace);
        try {
          const files = await readdir(dir);
          await Promise.all(
            files
              .filter((f) => f.endsWith(".json"))
              .map((f) => rm(join(dir, f)))
          );
        } catch {
          // Directory may not exist
        }
      }
    } else {
      this.memory.clear();
      if (this.persistDir) {
        try {
          const namespaces = await readdir(this.persistDir);
          await Promise.all(
            namespaces.map(async (ns) => {
              const dir = join(this.persistDir!, ns);
              try {
                const files = await readdir(dir);
                await Promise.all(
                  files
                    .filter((f) => f.endsWith(".json"))
                    .map((f) => rm(join(dir, f)))
                );
              } catch {
                // Ignore
              }
            })
          );
        } catch {
          // Persist dir may not exist
        }
      }
    }
  }

  /**
   * Create a deep copy of a checkpoint.
   */
  private cloneCheckpoint<T>(cp: Checkpoint<T>): Checkpoint<T> {
    return {
      ...cp,
      data: JSON.parse(JSON.stringify(cp.data)),
      metadata: cp.metadata ? { ...cp.metadata } : undefined,
    };
  }
}

/**
 * Create a CheckpointManager with persistence in the default stridectl directory.
 * @returns CheckpointManager configured for ~/.stridectl/checkpoints/
 */
export function createDefaultCheckpointManager(): CheckpointManager {
  const baseDir = join(homedir(), ".stridectl", "checkpoints");
  return new CheckpointManager(baseDir);
}