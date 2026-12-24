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
import {
  buildCheckpoint,
  cloneCheckpoint,
  computeRetryDelay,
  mergeRetryPolicy,
  missingCheckpointIds,
  parseCheckpointFile,
  type Checkpoint,
  type RetryPolicy,
} from "./resilience-core.js";

export type { Checkpoint, RetryPolicy } from "./resilience-core.js";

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
  const mergedPolicy: RetryPolicy = mergeRetryPolicy(policy);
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

      await sleepFn(computeRetryDelay(mergedPolicy, attempt, Math.random()));
    }
  }

  throw lastError;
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
    const existing = this.memory.get(namespace)?.get(id);

    const checkpoint: Checkpoint<T> = buildCheckpoint({
      namespace,
      id,
      step,
      data,
      metadata,
      existingCreatedAt: existing?.createdAt ?? null,
      nowIso: now,
    });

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
      const checkpoint = parseCheckpointFile<T>(content);
      if (!checkpoint) return undefined;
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
          for (const id of missingCheckpointIds(this.memory.get(namespace)?.keys() ?? [], files)) {
            const cp = await this.load(namespace, id);
            if (cp) results.push(cp);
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
              for (const id of missingCheckpointIds(this.memory.get(ns)?.keys() ?? [], files)) {
                const cp = await this.load(ns, id);
                if (cp) results.push(cp);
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
    return cloneCheckpoint(cp);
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