import { createHash } from 'node:crypto';

export type PromptCacheLayerName = 'system' | 'tools' | 'workspace' | 'task';

export interface PromptCacheLayer {
  name: PromptCacheLayerName;
  content: string;
  sha256: string;
  byteLength: number;
}

export interface PromptCacheEntry {
  cacheKey: string;
  prefixHash: string;
  layers: PromptCacheLayer[];
  createdAtMs: number;
  lastHitAtMs: number;
  hits: number;
}

export interface PromptCacheStats {
  size: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
}

export function hashPromptContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function buildPromptLayers(
  parts: Partial<Record<PromptCacheLayerName, string>>,
): PromptCacheLayer[] {
  const order: PromptCacheLayerName[] = ['system', 'tools', 'workspace', 'task'];
  const layers: PromptCacheLayer[] = [];
  for (const name of order) {
    const content = parts[name];
    if (typeof content !== 'string' || content.length === 0) continue;
    layers.push({
      name,
      content,
      sha256: hashPromptContent(content),
      byteLength: Buffer.byteLength(content, 'utf8'),
    });
  }
  return layers;
}

export function computePromptCacheKey(layers: PromptCacheLayer[]): string {
  const joined = layers.map((l) => `${l.name}:${l.sha256}`).join('|');
  return hashPromptContent(joined);
}

/**
 * Deterministic, in-memory content-hash prompt cache for layered prompt prefixes.
 * Stable layers (system, tools, workspace) share a prefixHash across tasks.
 */
export class PromptCacheManager {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, PromptCacheEntry>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: { maxEntries?: number; ttlMs?: number } = {}) {
    const maxEntries = options.maxEntries ?? 128;
    const ttlMs = options.ttlMs ?? 3_600_000;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError(`maxEntries must be a positive integer, got ${maxEntries}`);
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError(`ttlMs must be a positive number, got ${ttlMs}`);
    }
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  resolve(
    parts: Partial<Record<PromptCacheLayerName, string>>,
    nowMs: number = Date.now(),
  ): { hit: boolean; entry: PromptCacheEntry } {
    this.pruneExpired(nowMs);
    const layers = buildPromptLayers(parts);
    const cacheKey = computePromptCacheKey(layers);
    const stableLayers = layers.filter((l) => l.name !== 'task');
    const prefixHash = computePromptCacheKey(stableLayers);

    const existing = this.entries.get(cacheKey);
    if (existing) {
      this.hits += 1;
      existing.hits += 1;
      existing.lastHitAtMs = nowMs;
      // Refresh LRU position
      this.entries.delete(cacheKey);
      this.entries.set(cacheKey, existing);
      return { hit: true, entry: existing };
    }

    this.misses += 1;
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
        this.evictions += 1;
      }
    }

    const entry: PromptCacheEntry = {
      cacheKey,
      prefixHash,
      layers,
      createdAtMs: nowMs,
      lastHitAtMs: nowMs,
      hits: 0,
    };
    this.entries.set(cacheKey, entry);
    return { hit: false, entry };
  }

  pruneExpired(nowMs: number = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (nowMs - entry.lastHitAtMs >= this.ttlMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  getStats(): PromptCacheStats {
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}
