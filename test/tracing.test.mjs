import test from "node:test";
import assert from "node:assert/strict";
import {
  TraceCorrelator,
  injectTraceEnv,
  extractTraceEnv,
  attachTraceContext,
  createTraceContextFromSpan,
  TRACE_ENV_VARS,
  defaultCorrelator,
} from "../src/runtime/tracing.ts";

test("MAH-008: TraceCorrelator - startTrace creates root span with unique IDs", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task.graph.execute", { agentId: "agent-planner-001" });

  assert.ok(span.traceId, "traceId should be present");
  assert.ok(span.spanId, "spanId should be present");
  assert.equal(span.traceId.length, 32, "traceId should be 32-char UUID");
  assert.equal(span.spanId.length, 32, "spanId should be 32-char UUID");
  assert.equal(span.name, "task.graph.execute");
  assert.equal(span.agentId, "agent-planner-001");
  assert.equal(span.parentSpanId, undefined);
  assert.equal(span.status, "running");
  assert.equal(span.startTime > 0, true);
  assert.equal(span.endTime, undefined);
  assert.deepEqual(span.attributes, {});
  assert.deepEqual(span.events, []);
  assert.equal(span.error, undefined);
});

test("MAH-008: TraceCorrelator - startTrace accepts custom attributes", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("root", {
    agentId: "agent-a",
    attributes: { goal: "refactor", priority: "high" },
  });

  assert.deepEqual(span.attributes, { goal: "refactor", priority: "high" });
});

test("MAH-008: TraceCorrelator - startSpan creates child span in existing trace", () => {
  const correlator = new TraceCorrelator();
  const root = correlator.startTrace("graph.execute", { agentId: "planner" });
  const child = correlator.startSpan(root.traceId, "agent.coder.execute", {
    parentSpanId: root.spanId,
    agentId: "coder",
    attributes: { model: "gpt-4" },
  });

  assert.ok(child);
  assert.equal(child.traceId, root.traceId, "child shares traceId with parent");
  assert.notEqual(child.spanId, root.spanId, "child has unique spanId");
  assert.equal(child.parentSpanId, root.spanId, "child references parent spanId");
  assert.equal(child.agentId, "coder");
  assert.deepEqual(child.attributes, { model: "gpt-4" });
});

test("MAH-008: TraceCorrelator - startSpan without parentSpanId links to root span", () => {
  const correlator = new TraceCorrelator();
  const root = correlator.startTrace("graph.execute", { agentId: "planner" });
  const child = correlator.startSpan(root.traceId, "agent.coder.execute", {
    agentId: "coder",
  });

  assert.ok(child);
  assert.equal(child.parentSpanId, root.spanId, "defaults to root span as parent");
});

test("MAH-008: TraceCorrelator - startSpan returns undefined for unknown trace", () => {
  const correlator = new TraceCorrelator();
  const child = correlator.startSpan("unknown-trace", "span");
  assert.equal(child, undefined);
});

test("MAH-008: TraceCorrelator - endSpan marks span as completed", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task");
  const ended = correlator.endSpan(span.spanId, { status: "ok" });

  assert.ok(ended);
  assert.equal(ended.status, "ok");
  assert.ok(ended.endTime > 0);
  assert.equal(ended.endTime >= ended.startTime, true);
  assert.equal(ended.error, undefined);
});

test("MAH-008: TraceCorrelator - endSpan with error status", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task");
  const ended = correlator.endSpan(span.spanId, {
    status: "error",
    error: "timeout",
    attributes: { retryCount: 3 },
  });

  assert.ok(ended);
  assert.equal(ended.status, "error");
  assert.equal(ended.error, "timeout");
  assert.deepEqual(ended.attributes, { retryCount: 3 });
});

test("MAH-008: TraceCorrelator - endSpan returns undefined for unknown span", () => {
  const correlator = new TraceCorrelator();
  const ended = correlator.endSpan("unknown-span");
  assert.equal(ended, undefined);
});

test("MAH-008: TraceCorrelator - endSpan is idempotent", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task");
  correlator.endSpan(span.spanId, { status: "ok" });
  const secondEnd = correlator.endSpan(span.spanId, { status: "error", error: "late" });

  assert.ok(secondEnd);
  assert.equal(secondEnd.status, "ok", "first end wins, status unchanged");
  assert.equal(secondEnd.error, undefined, "first end wins, error unchanged");
});

test("MAH-008: TraceCorrelator - addEvent records event on running span", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task", { agentId: "agent-1" });
  const added = correlator.addEvent(span.spanId, "llm.call.start", { model: "gpt-4", tokens: 100 });

  assert.equal(added, true);
  const updated = correlator.getSpan(span.spanId);
  assert.ok(updated);
  assert.equal(updated.events.length, 1);
  assert.equal(updated.events[0].name, "llm.call.start");
  assert.deepEqual(updated.events[0].attributes, { model: "gpt-4", tokens: 100 });
  assert.ok(updated.events[0].timestamp);
});

test("MAH-008: TraceCorrelator - addEvent returns false for ended span", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task");
  correlator.endSpan(span.spanId);
  const added = correlator.addEvent(span.spanId, "late.event");

  assert.equal(added, false);
});

test("MAH-008: TraceCorrelator - addEvent returns false for unknown span", () => {
  const correlator = new TraceCorrelator();
  const added = correlator.addEvent("unknown", "event");
  assert.equal(added, false);
});

test("MAH-008: TraceCorrelator - getSpan retrieves span by ID", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task", { agentId: "agent-1" });
  const found = correlator.getSpan(span.spanId);

  assert.ok(found);
  assert.equal(found.traceId, span.traceId);
  assert.equal(found.spanId, span.spanId);
  assert.equal(found.agentId, "agent-1");
});

test("MAH-008: TraceCorrelator - getSpan returns undefined for unknown span", () => {
  const correlator = new TraceCorrelator();
  const found = correlator.getSpan("unknown");
  assert.equal(found, undefined);
});

test("MAH-008: TraceCorrelator - getTrace returns all spans for a trace", () => {
  const correlator = new TraceCorrelator();
  const root = correlator.startTrace("graph", { agentId: "planner" });
  correlator.startSpan(root.traceId, "coder", { parentSpanId: root.spanId, agentId: "coder" });
  correlator.startSpan(root.traceId, "reviewer", { parentSpanId: root.spanId, agentId: "reviewer" });

  const spans = correlator.getTrace(root.traceId);
  assert.equal(spans.length, 3);
  const agentIds = spans.map((s) => s.agentId).sort();
  assert.deepEqual(agentIds, ["coder", "planner", "reviewer"]);
});

test("MAH-008: TraceCorrelator - getTrace returns empty array for unknown trace", () => {
  const correlator = new TraceCorrelator();
  const spans = correlator.getTrace("unknown");
  assert.deepEqual(spans, []);
});

test("MAH-008: TraceCorrelator - getSpanTree builds valid parent->children hierarchy", () => {
  const correlator = new TraceCorrelator();
  const root = correlator.startTrace("graph", { agentId: "planner" });
  const child1 = correlator.startSpan(root.traceId, "coder", { parentSpanId: root.spanId, agentId: "coder" });
  const child2 = correlator.startSpan(root.traceId, "reviewer", { parentSpanId: root.spanId, agentId: "reviewer" });
  const grandchild = correlator.startSpan(root.traceId, "subtask", { parentSpanId: child1.spanId, agentId: "coder" });

  const tree = correlator.getSpanTree(root.traceId);
  assert.equal(tree.length, 1, "single root");
  assert.equal(tree[0].span.spanId, root.spanId);
  assert.equal(tree[0].children.length, 2);

  const childNames = tree[0].children.map((c) => c.span.name).sort();
  assert.deepEqual(childNames, ["coder", "reviewer"]);

  const coderNode = tree[0].children.find((c) => c.span.name === "coder");
  assert.ok(coderNode);
  assert.equal(coderNode.children.length, 1);
  assert.equal(coderNode.children[0].span.name, "subtask");
});

test("MAH-008: TraceCorrelator - getSpanTree handles orphans as roots", () => {
  const correlator = new TraceCorrelator();
  const root = correlator.startTrace("graph", { agentId: "planner" });
  // Create orphan by explicitly setting parentSpanId to non-existent ID
  const orphan = correlator.startSpan(root.traceId, "orphan", { 
    parentSpanId: "non-existent-parent",
    agentId: "unknown" 
  });

  const tree = correlator.getSpanTree(root.traceId);
  assert.equal(tree.length, 2, "root + orphan both at root level");
  const rootNames = tree.map((n) => n.span.name).sort();
  assert.deepEqual(rootNames, ["graph", "orphan"]);
});

test("MAH-008: TraceCorrelator - getSpanTree returns empty for unknown trace", () => {
  const correlator = new TraceCorrelator();
  const tree = correlator.getSpanTree("unknown");
  assert.deepEqual(tree, []);
});

test("MAH-008: TraceCorrelator - formatTraceSummary aggregates correctly", () => {
  const correlator = new TraceCorrelator();
  const root = correlator.startTrace("graph", { agentId: "planner" });
  const child1 = correlator.startSpan(root.traceId, "coder", { parentSpanId: root.spanId, agentId: "coder" });
  const child2 = correlator.startSpan(root.traceId, "reviewer", { parentSpanId: root.spanId, agentId: "reviewer" });

  correlator.endSpan(root.spanId, { status: "ok" });
  correlator.endSpan(child1.spanId, { status: "ok" });
  correlator.endSpan(child2.spanId, { status: "error", error: "lint failed" });

  const summary = correlator.formatTraceSummary(root.traceId);
  assert.ok(summary);
  assert.equal(summary.traceId, root.traceId);
  assert.equal(summary.spanCount, 3);
  assert.deepEqual(summary.agentIds.sort(), ["coder", "planner", "reviewer"]);
  assert.ok(summary.durationMs >= 0);
  assert.equal(summary.errorCount, 1);
  assert.equal(summary.roots.length, 1);
  assert.equal(summary.roots[0].span.spanId, root.spanId);
});

test("MAH-008: TraceCorrelator - formatTraceSummary returns null for unknown trace", () => {
  const correlator = new TraceCorrelator();
  const summary = correlator.formatTraceSummary("unknown");
  assert.equal(summary, null);
});

test("MAH-008: TraceCorrelator - clear removes specific trace", () => {
  const correlator = new TraceCorrelator();
  const root1 = correlator.startTrace("trace1");
  const root2 = correlator.startTrace("trace2");

  assert.equal(correlator.traceCount, 2);
  correlator.clear(root1.traceId);
  assert.equal(correlator.traceCount, 1);
  assert.equal(correlator.getTrace(root1.traceId).length, 0);
  assert.equal(correlator.getTrace(root2.traceId).length, 1);
});

test("MAH-008: TraceCorrelator - clear with no args removes all traces", () => {
  const correlator = new TraceCorrelator();
  correlator.startTrace("trace1");
  correlator.startTrace("trace2");

  correlator.clear();
  assert.equal(correlator.traceCount, 0);
  assert.equal(correlator.spanCount, 0);
});

test("MAH-008: TraceCorrelator - injectable nowFn for deterministic testing", () => {
  let clock = 1000;
  const correlator = new TraceCorrelator({ nowFn: () => clock });

  const span = correlator.startTrace("task");
  assert.equal(span.startTime, 1000);

  clock = 2000;
  correlator.endSpan(span.spanId);
  const ended = correlator.getSpan(span.spanId);
  assert.ok(ended);
  assert.equal(ended.endTime, 2000);

  // Test addEvent with clock - need a running span
  clock = 3000;
  const span2 = correlator.startTrace("task2");
  correlator.addEvent(span2.spanId, "event");
  const withEvent = correlator.getSpan(span2.spanId);
  assert.ok(withEvent);
  assert.equal(withEvent.events[0].timestamp, new Date(3000).toISOString());
});

test("MAH-008: Three-agent trace correlation shares traceId", () => {
  const correlator = new TraceCorrelator();

  // Agent 1 (planner) starts the trace
  const plannerSpan = correlator.startTrace("task.graph.execute", { agentId: "agent-planner-001" });

  // Agent 2 (coder) creates child span
  const coderSpan = correlator.startSpan(plannerSpan.traceId, "agent.coder.execute", {
    parentSpanId: plannerSpan.spanId,
    agentId: "agent-coder-002",
  });

  // Agent 3 (reviewer) creates child span
  const reviewerSpan = correlator.startSpan(plannerSpan.traceId, "agent.reviewer.execute", {
    parentSpanId: plannerSpan.spanId,
    agentId: "agent-reviewer-003",
  });

  // All three share the same traceId
  assert.equal(plannerSpan.traceId, coderSpan.traceId);
  assert.equal(plannerSpan.traceId, reviewerSpan.traceId);
  assert.equal(coderSpan.traceId, reviewerSpan.traceId);

  // But have unique spanIds
  const spanIds = new Set([plannerSpan.spanId, coderSpan.spanId, reviewerSpan.spanId]);
  assert.equal(spanIds.size, 3);

  // Parent-child relationships correct
  assert.equal(coderSpan.parentSpanId, plannerSpan.spanId);
  assert.equal(reviewerSpan.parentSpanId, plannerSpan.spanId);

  // End all spans
  correlator.endSpan(plannerSpan.spanId, { status: "ok" });
  correlator.endSpan(coderSpan.spanId, { status: "ok" });
  correlator.endSpan(reviewerSpan.spanId, { status: "error", error: "test failed" });

  const summary = correlator.formatTraceSummary(plannerSpan.traceId);
  assert.equal(summary.spanCount, 3);
  assert.equal(summary.agentIds.length, 3);
  assert.equal(summary.errorCount, 1);
});

test("MAH-008: Environment inject/extract round-trip", () => {
  const ctx = {
    traceId: "abc123traceid",
    spanId: "def456spanid",
    parentSpanId: "parent789",
  };

  const env = injectTraceEnv(ctx, { EXISTING_VAR: "value" });
  assert.equal(env.STRIDECTL_TRACE_ID, "abc123traceid");
  assert.equal(env.STRIDECTL_SPAN_ID, "def456spanid");
  assert.equal(env.STRIDECTL_PARENT_SPAN_ID, "parent789");
  assert.equal(env.EXISTING_VAR, "value");

  const extracted = extractTraceEnv(env);
  assert.ok(extracted);
  assert.equal(extracted.traceId, "abc123traceid");
  assert.equal(extracted.spanId, "def456spanid");
  assert.equal(extracted.parentSpanId, "parent789");
});

test("MAH-008: Environment extract handles missing parentSpanId", () => {
  const ctx = {
    traceId: "abc123traceid",
    spanId: "def456spanid",
  };

  const env = injectTraceEnv(ctx);
  assert.equal(env.STRIDECTL_PARENT_SPAN_ID, "");

  const extracted = extractTraceEnv(env);
  assert.ok(extracted);
  assert.equal(extracted.traceId, "abc123traceid");
  assert.equal(extracted.spanId, "def456spanid");
  assert.equal(extracted.parentSpanId, undefined);
});

test("MAH-008: Environment extract returns undefined for missing traceId", () => {
  const env = { STRIDECTL_SPAN_ID: "span123" };
  const extracted = extractTraceEnv(env);
  assert.equal(extracted, undefined);
});

test("MAH-008: Environment extract returns undefined for missing spanId", () => {
  const env = { STRIDECTL_TRACE_ID: "trace123" };
  const extracted = extractTraceEnv(env);
  assert.equal(extracted, undefined);
});

test("MAH-008: Environment extract works with process.env-like object (undefined values)", () => {
  const env = {
    STRIDECTL_TRACE_ID: "trace123",
    STRIDECTL_SPAN_ID: "span123",
    STRIDECTL_PARENT_SPAN_ID: undefined,
    OTHER_VAR: "value",
  };
  const extracted = extractTraceEnv(env);
  assert.ok(extracted);
  assert.equal(extracted.traceId, "trace123");
  assert.equal(extracted.spanId, "span123");
  assert.equal(extracted.parentSpanId, undefined);
});

test("MAH-008: attachTraceContext merges context into event object", () => {
  const event = { type: "tool", payload: { tool: "read", file: "test.ts" } };
  const ctx = {
    traceId: "trace123",
    spanId: "span456",
    parentSpanId: "parent789",
  };

  const enriched = attachTraceContext(event, ctx);
  assert.equal(enriched.type, "tool");
  assert.deepEqual(enriched.payload, { tool: "read", file: "test.ts" });
  assert.equal(enriched.traceId, "trace123");
  assert.equal(enriched.spanId, "span456");
  assert.equal(enriched.parentSpanId, "parent789");
});

test("MAH-008: attachTraceContext works without parentSpanId", () => {
  const event = { type: "text", payload: { text: "hello" } };
  const ctx = { traceId: "trace123", spanId: "span456" };

  const enriched = attachTraceContext(event, ctx);
  assert.equal(enriched.traceId, "trace123");
  assert.equal(enriched.spanId, "span456");
  assert.equal(enriched.parentSpanId, undefined);
});

test("MAH-008: createTraceContextFromSpan creates context from span", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task", { agentId: "agent-1" });
  const ctx = createTraceContextFromSpan(span);

  assert.equal(ctx.traceId, span.traceId);
  assert.equal(ctx.spanId, span.spanId);
  assert.equal(ctx.parentSpanId, span.parentSpanId);
});

test("MAH-008: defaultCorrelator singleton exists and works", () => {
  const span = defaultCorrelator.startTrace("default.test");
  assert.ok(span.traceId);
  assert.ok(span.spanId);
  defaultCorrelator.clear(); // Clean up
});

test("MAH-008: TRACE_ENV_VARS constants are correct", () => {
  assert.equal(TRACE_ENV_VARS.TRACE_ID, "STRIDECTL_TRACE_ID");
  assert.equal(TRACE_ENV_VARS.SPAN_ID, "STRIDECTL_SPAN_ID");
  assert.equal(TRACE_ENV_VARS.PARENT_SPAN_ID, "STRIDECTL_PARENT_SPAN_ID");
});

test("MAH-008: Complex multi-level span tree with events and attributes", () => {
  const correlator = new TraceCorrelator({ nowFn: () => 1000 });

  // Root: planner creates task graph
  const root = correlator.startTrace("task.graph", { agentId: "planner", attributes: { goal: "refactor" } });
  correlator.addEvent(root.spanId, "plan.created", { nodes: 3 });

  // Level 1: coder and reviewer as children of planner
  const coder = correlator.startSpan(root.traceId, "coder.implement", {
    parentSpanId: root.spanId,
    agentId: "coder",
    attributes: { files: ["a.ts", "b.ts"] },
  });
  const reviewer = correlator.startSpan(root.traceId, "reviewer.check", {
    parentSpanId: root.spanId,
    agentId: "reviewer",
  });

  // Level 2: coder has sub-tasks
  const subtask1 = correlator.startSpan(root.traceId, "coder.edit.a", {
    parentSpanId: coder.spanId,
    agentId: "coder",
  });
  const subtask2 = correlator.startSpan(root.traceId, "coder.edit.b", {
    parentSpanId: coder.spanId,
    agentId: "coder",
  });

  // Add events to spans
  correlator.addEvent(coder.spanId, "llm.stream.start", { model: "gpt-4" });
  correlator.addEvent(subtask1.spanId, "tool.edit", { file: "a.ts" });
  correlator.addEvent(subtask2.spanId, "tool.edit", { file: "b.ts" });
  correlator.addEvent(reviewer.spanId, "llm.stream.start", { model: "gpt-4" });

  // End spans with various statuses
  correlator.endSpan(subtask1.spanId, { status: "ok" });
  correlator.endSpan(subtask2.spanId, { status: "ok" });
  correlator.endSpan(coder.spanId, { status: "ok", attributes: { edits: 2 } });
  correlator.endSpan(reviewer.spanId, { status: "error", error: "lint failed" });
  correlator.endSpan(root.spanId, { status: "error", error: "review failed" });

  // Verify tree structure
  const tree = correlator.getSpanTree(root.traceId);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].span.name, "task.graph");
  assert.equal(tree[0].children.length, 2);

  const coderNode = tree[0].children.find((n) => n.span.name === "coder.implement");
  assert.ok(coderNode);
  assert.equal(coderNode.children.length, 2);
  const coderChildNames = coderNode.children.map((n) => n.span.name).sort();
  assert.deepEqual(coderChildNames, ["coder.edit.a", "coder.edit.b"]);

  // Verify summary
  const summary = correlator.formatTraceSummary(root.traceId);
  assert.equal(summary.spanCount, 5);
  assert.deepEqual(summary.agentIds.sort(), ["coder", "planner", "reviewer"]);
  assert.equal(summary.errorCount, 2);
  assert.equal(summary.roots.length, 1);

  // Verify events preserved
  const coderSpan = correlator.getSpan(coder.spanId);
  assert.equal(coderSpan.events.length, 1);
  assert.equal(coderSpan.events[0].name, "llm.stream.start");

  const subtask1Span = correlator.getSpan(subtask1.spanId);
  assert.equal(subtask1Span.events.length, 1);
  assert.equal(subtask1Span.events[0].name, "tool.edit");
});

test("MAH-008: TraceCorrelator - span attributes merged on endSpan", () => {
  const correlator = new TraceCorrelator();
  const span = correlator.startTrace("task", { attributes: { initial: "value" } });

  correlator.endSpan(span.spanId, { attributes: { final: "value", initial: "overridden" } });
  const ended = correlator.getSpan(span.spanId);
  assert.ok(ended);

  assert.deepEqual(ended.attributes, { initial: "overridden", final: "value" });
});

test("MAH-008: TraceCorrelator - multiple traces independent", () => {
  const correlator = new TraceCorrelator();

  const trace1Root = correlator.startTrace("trace1", { agentId: "a1" });
  const trace2Root = correlator.startTrace("trace2", { agentId: "a2" });

  correlator.startSpan(trace1Root.traceId, "child1", { parentSpanId: trace1Root.spanId });
  correlator.startSpan(trace2Root.traceId, "child2", { parentSpanId: trace2Root.spanId });

  assert.equal(correlator.traceCount, 2);
  assert.equal(correlator.getTrace(trace1Root.traceId).length, 2);
  assert.equal(correlator.getTrace(trace2Root.traceId).length, 2);

  const summary1 = correlator.formatTraceSummary(trace1Root.traceId);
  const summary2 = correlator.formatTraceSummary(trace2Root.traceId);
  assert.ok(summary1);
  assert.ok(summary2);
  assert.equal(summary1.agentIds[0], "a1");
  assert.equal(summary2.agentIds[0], "a2");
});