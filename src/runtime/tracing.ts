/**
 * Multi-Agent Headless Architecture — Distributed Trace Correlation (MAH-008).
 *
 * Provides trace context propagation, span management, and trace correlation
 * across multiple agents in a fleet. Pure, additive module with zero external dependencies.
 */

import { randomUUID } from "node:crypto";

/**
 * Trace context for propagation across agent boundaries.
 * Carries the trace ID, current span ID, and optional parent span ID.
 */
export interface TraceContext {
  /** Unique identifier for the entire trace (shared across all agents in a task graph). */
  traceId: string;
  /** Unique identifier for the current span. */
  spanId: string;
  /** Parent span ID, if this span is a child of another. */
  parentSpanId?: string;
}

/**
 * A single event within a span's lifecycle.
 */
export interface SpanEvent {
  /** ISO timestamp when the event occurred. */
  timestamp: string;
  /** Name of the event (e.g., "llm.call", "tool.invoke", "cache.hit"). */
  name: string;
  /** Optional key-value attributes for the event. */
  attributes?: Record<string, unknown>;
}

/**
 * A span represents a unit of work within a trace.
 * Spans form a tree structure via parentSpanId references.
 */
export interface Span {
  /** Trace ID this span belongs to. */
  traceId: string;
  /** Unique span identifier. */
  spanId: string;
  /** Parent span ID, if this span has a parent. */
  parentSpanId?: string;
  /** Human-readable name for the span (e.g., "agent.planner.execute", "llm.stream"). */
  name: string;
  /** Optional agent ID that owns this span. */
  agentId?: string;
  /** Start time in milliseconds since epoch (injectable for testing). */
  startTime: number;
  /** End time in milliseconds since epoch (set when span ends). */
  endTime?: number;
  /** Current status of the span. */
  status: "running" | "ok" | "error";
  /** Error message if status is "error". */
  error?: string;
  /** Arbitrary key-value attributes for the span. */
  attributes: Record<string, unknown>;
  /** Events recorded during the span's lifetime. */
  events: SpanEvent[];
}

/**
 * Tree node for representing span hierarchy.
 */
export interface SpanTreeNode {
  /** The span this node represents. */
  span: Span;
  /** Child spans in the tree. */
  children: SpanTreeNode[];
}

/**
 * Summary of a trace for quick aggregation and display.
 */
export interface TraceSummary {
  /** Trace identifier. */
  traceId: string;
  /** Total number of spans in the trace. */
  spanCount: number;
  /** Unique agent IDs that contributed spans to this trace. */
  agentIds: string[];
  /** Total duration of the trace in milliseconds (from earliest start to latest end). */
  durationMs: number;
  /** Number of spans with error status. */
  errorCount: number;
  /** Root spans of the trace (those without parents or with missing parents). */
  roots: SpanTreeNode[];
}

/**
 * Options for starting a new trace.
 */
interface StartTraceOptions {
  /** Optional agent ID that owns the root span. */
  agentId?: string;
  /** Optional initial attributes for the root span. */
  attributes?: Record<string, unknown>;
}

/**
 * Options for starting a child span.
 */
interface StartSpanOptions {
  /** Optional parent span ID (defaults to root span of trace if not provided). */
  parentSpanId?: string;
  /** Optional agent ID that owns this span. */
  agentId?: string;
  /** Optional initial attributes for the span. */
  attributes?: Record<string, unknown>;
}

/**
 * Options for ending a span.
 */
interface EndSpanOptions {
  /** Final status of the span (default: "ok"). */
  status?: "ok" | "error";
  /** Error message if status is "error". */
  error?: string;
  /** Optional additional attributes to merge at end time. */
  attributes?: Record<string, unknown>;
}

/**
 * Internal span storage with helper methods.
 */
interface SpanRecord extends Span {
  /** Whether this span has been ended. */
  ended: boolean;
}

/**
 * Distributed trace correlator for managing traces and spans across agents.
 *
 * Features:
 * - Trace/span creation with unique IDs
 * - Parent-child span hierarchy
 * - Event recording within spans
 * - Trace tree reconstruction
 * - Environment variable injection/extraction for cross-process propagation
 * - Trace context attachment to arbitrary objects
 * - Injectable clock for deterministic testing
 */
export class TraceCorrelator {
  private readonly traces = new Map<string, Map<string, SpanRecord>>();
  private readonly nowFn: () => number;

  /**
   * Create a new TraceCorrelator.
   * @param options - Optional configuration including injectable clock.
   */
  constructor(options: { nowFn?: () => number } = {}) {
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  /**
   * Generate a new unique ID (UUID v4 without hyphens for compactness).
   */
  private generateId(): string {
    return randomUUID().replace(/-/g, "");
  }

  /**
   * Get or create the span map for a trace.
   */
  private getTraceMap(traceId: string): Map<string, SpanRecord> {
    let traceMap = this.traces.get(traceId);
    if (!traceMap) {
      traceMap = new Map();
      this.traces.set(traceId, traceMap);
    }
    return traceMap;
  }

  /**
   * Start a new trace with a root span.
   * @param name - Name of the root span (e.g., "task.graph.execute").
   * @param options - Optional agent ID and attributes.
   * @returns The created root span.
   */
  startTrace(name: string, options: StartTraceOptions = {}): Span {
    const traceId = this.generateId();
    const spanId = this.generateId();
    const now = this.nowFn();

    const span: SpanRecord = {
      traceId,
      spanId,
      parentSpanId: undefined,
      name,
      agentId: options.agentId,
      startTime: now,
      endTime: undefined,
      status: "running",
      error: undefined,
      attributes: options.attributes ?? {},
      events: [],
      ended: false,
    };

    this.getTraceMap(traceId).set(spanId, span);
    return { ...span };
  }

  /**
   * Start a new child span within an existing trace.
   * @param traceId - The trace ID to add the span to.
   * @param name - Name of the span (e.g., "agent.coder.execute", "llm.stream").
   * @param options - Optional parent span ID, agent ID, and attributes.
   * @returns The created span, or undefined if trace not found.
   */
  startSpan(traceId: string, name: string, options: StartSpanOptions = {}): Span | undefined {
    const traceMap = this.traces.get(traceId);
    if (!traceMap) {
      return undefined;
    }

    const spanId = this.generateId();
    const now = this.nowFn();

    // If no parentSpanId provided, try to find a root span to use as parent
    let parentSpanId = options.parentSpanId;
    if (!parentSpanId) {
      for (const span of traceMap.values()) {
        if (!span.parentSpanId) {
          parentSpanId = span.spanId;
          break;
        }
      }
    }

    const span: SpanRecord = {
      traceId,
      spanId,
      parentSpanId,
      name,
      agentId: options.agentId,
      startTime: now,
      endTime: undefined,
      status: "running",
      error: undefined,
      attributes: options.attributes ?? {},
      events: [],
      ended: false,
    };

    traceMap.set(spanId, span);
    return { ...span };
  }

  /**
   * End a span with optional status, error, and attributes.
   * @param spanId - The span ID to end.
   * @param options - Optional status, error message, and attributes.
   * @returns The updated span, or undefined if not found.
   */
  endSpan(spanId: string, options: EndSpanOptions = {}): Span | undefined {
    for (const traceMap of this.traces.values()) {
      const span = traceMap.get(spanId);
      if (span) {
        if (span.ended) {
          // Already ended, return current state
          return { ...span };
        }

        const now = this.nowFn();
        span.endTime = now;
        span.status = options.status ?? "ok";
        span.error = options.error;
        span.attributes = { ...span.attributes, ...(options.attributes ?? {}) };
        span.ended = true;

        return { ...span };
      }
    }
    return undefined;
  }

  /**
   * Add an event to a span.
   * @param spanId - The span ID to add the event to.
   * @param name - Event name (e.g., "llm.call.start", "tool.invoke").
   * @param attributes - Optional event attributes.
   * @returns true if event was added, false if span not found or already ended.
   */
  addEvent(spanId: string, name: string, attributes?: Record<string, unknown>): boolean {
    for (const traceMap of this.traces.values()) {
      const span = traceMap.get(spanId);
      if (span) {
        if (span.ended) {
          return false;
        }
        span.events.push({
          timestamp: new Date(this.nowFn()).toISOString(),
          name,
          attributes,
        });
        return true;
      }
    }
    return false;
  }

  /**
   * Get a span by ID.
   * @param spanId - The span ID to retrieve.
   * @returns The span, or undefined if not found.
   */
  getSpan(spanId: string): Span | undefined {
    for (const traceMap of this.traces.values()) {
      const span = traceMap.get(spanId);
      if (span) {
        return { ...span };
      }
    }
    return undefined;
  }

  /**
   * Get all spans for a trace.
   * @param traceId - The trace ID to retrieve spans for.
   * @returns Array of spans in the trace (empty if trace not found).
   */
  getTrace(traceId: string): Span[] {
    const traceMap = this.traces.get(traceId);
    if (!traceMap) {
      return [];
    }
    return [...traceMap.values()].map((span) => ({ ...span }));
  }

  /**
   * Build a span tree for a trace.
   * @param traceId - The trace ID to build the tree for.
   * @returns Array of root SpanTreeNode(s) (orphans at root level).
   */
  getSpanTree(traceId: string): SpanTreeNode[] {
    const traceMap = this.traces.get(traceId);
    if (!traceMap) {
      return [];
    }

    // Build node map
    const nodeMap = new Map<string, SpanTreeNode>();
    for (const span of traceMap.values()) {
      nodeMap.set(span.spanId, { span: { ...span }, children: [] });
    }

    // Link children to parents
    const roots: SpanTreeNode[] = [];
    for (const node of nodeMap.values()) {
      const parentSpanId = node.span.parentSpanId;
      if (parentSpanId && nodeMap.has(parentSpanId)) {
        nodeMap.get(parentSpanId)!.children.push(node);
      } else {
        // No parent or parent not in trace -> root
        roots.push(node);
      }
    }

    // Sort children by startTime for consistent ordering
    for (const node of nodeMap.values()) {
      node.children.sort((a, b) => a.span.startTime - b.span.startTime);
    }
    roots.sort((a, b) => a.span.startTime - b.span.startTime);

    return roots;
  }

  /**
   * Format a trace summary with aggregated metrics.
   * @param traceId - The trace ID to summarize.
   * @returns TraceSummary object, or null if trace not found.
   */
  formatTraceSummary(traceId: string): TraceSummary | null {
    const traceMap = this.traces.get(traceId);
    if (!traceMap) {
      return null;
    }

    const spans = [...traceMap.values()];
    if (spans.length === 0) {
      return {
        traceId,
        spanCount: 0,
        agentIds: [],
        durationMs: 0,
        errorCount: 0,
        roots: [],
      };
    }

    const agentIds = new Set<string>();
    let minStart = Infinity;
    let maxEnd = -Infinity;
    let errorCount = 0;

    for (const span of spans) {
      if (span.agentId) {
        agentIds.add(span.agentId);
      }
      minStart = Math.min(minStart, span.startTime);
      if (span.endTime !== undefined) {
        maxEnd = Math.max(maxEnd, span.endTime);
      }
      if (span.status === "error") {
        errorCount++;
      }
    }

    const durationMs = maxEnd > minStart ? maxEnd - minStart : 0;
    const roots = this.getSpanTree(traceId);

    return {
      traceId,
      spanCount: spans.length,
      agentIds: [...agentIds].sort(),
      durationMs,
      errorCount,
      roots,
    };
  }

  /**
   * Clear a specific trace or all traces.
   * @param traceId - Optional trace ID to clear. If omitted, clears all traces.
   */
  clear(traceId?: string): void {
    if (traceId) {
      this.traces.delete(traceId);
    } else {
      this.traces.clear();
    }
  }

  /** Number of traces currently tracked. */
  get traceCount(): number {
    return this.traces.size;
  }

  /** Total number of spans across all traces. */
  get spanCount(): number {
    let count = 0;
    for (const traceMap of this.traces.values()) {
      count += traceMap.size;
    }
    return count;
  }
}

/**
 * Environment variable names for trace context propagation.
 */
export const TRACE_ENV_VARS = {
  TRACE_ID: "STRIDECTL_TRACE_ID",
  SPAN_ID: "STRIDECTL_SPAN_ID",
  PARENT_SPAN_ID: "STRIDECTL_PARENT_SPAN_ID",
} as const;

/**
 * Inject trace context into environment variables.
 * @param ctx - The trace context to inject.
 * @param env - Optional existing environment object to merge into (defaults to empty object).
 * @returns New environment object with trace context variables set.
 */
export function injectTraceEnv(
  ctx: TraceContext,
  env: Record<string, string> = {}
): Record<string, string> {
  return {
    ...env,
    [TRACE_ENV_VARS.TRACE_ID]: ctx.traceId,
    [TRACE_ENV_VARS.SPAN_ID]: ctx.spanId,
    [TRACE_ENV_VARS.PARENT_SPAN_ID]: ctx.parentSpanId ?? "",
  };
}

/**
 * Extract trace context from environment variables.
 * @param env - Environment object to extract from (e.g., process.env).
 * @returns TraceContext if all required variables are present, undefined otherwise.
 */
export function extractTraceEnv(
  env: Record<string, string | undefined>
): TraceContext | undefined {
  const traceId = env[TRACE_ENV_VARS.TRACE_ID];
  const spanId = env[TRACE_ENV_VARS.SPAN_ID];
  const parentSpanId = env[TRACE_ENV_VARS.PARENT_SPAN_ID];

  if (!traceId || !spanId) {
    return undefined;
  }

  return {
    traceId,
    spanId,
    parentSpanId: parentSpanId && parentSpanId !== "" ? parentSpanId : undefined,
  };
}

/**
 * Attach trace context to an event/object for propagation.
 * @param event - The object to attach context to.
 * @param ctx - The trace context to attach.
 * @returns New object with trace context properties merged in.
 */
export function attachTraceContext<T extends Record<string, unknown>>(
  event: T,
  ctx: TraceContext
): T & TraceContext {
  return {
    ...event,
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    parentSpanId: ctx.parentSpanId,
  };
}

/**
 * Create a TraceContext from a span (for propagation to child operations).
 * @param span - The span to create context from.
 * @returns TraceContext with the span's traceId, spanId, and parentSpanId.
 */
export function createTraceContextFromSpan(span: Span): TraceContext {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
  };
}

/**
 * Default singleton instance for convenience.
 */
export const defaultCorrelator = new TraceCorrelator();