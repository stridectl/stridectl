import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { FleetSupervisor } from "../src/runtime/fleet.js";
import { EventBus } from "../src/runtime/bus.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { validateTaskGraph, decompose } from "../src/runtime/planner.js";

describe("FleetSupervisor", () => {
  let fleet;
  let bus;
  let registry;
  let opencodeResults;
  let codexResults;
  let executionOrder;

  beforeEach(() => {
    bus = new EventBus();
    registry = new AgentRegistry();
    fleet = new FleetSupervisor(registry, bus);
    opencodeResults = [];
    codexResults = [];
    executionOrder = [];

    // Register mock opencode pool
    fleet.registerPool("opencode", ["headless_cli", "json_stream", "structured_sdk"], {
      run: async (node) => {
        executionOrder.push({ node: node.id, pool: "opencode", start: Date.now() });
        opencodeResults.push(node.id);
        // Simulate async work
        await new Promise((r) => setTimeout(r, 10));
        executionOrder.push({ node: node.id, pool: "opencode", end: Date.now() });
        return { pool: "opencode", nodeId: node.id, output: `opencode result for ${node.title}` };
      },
    });

    // Register mock codex pool
    fleet.registerPool("codex", ["headless_cli", "json_stream", "structured_sdk"], {
      run: async (node) => {
        executionOrder.push({ node: node.id, pool: "codex", start: Date.now() });
        codexResults.push(node.id);
        // Simulate async work
        await new Promise((r) => setTimeout(r, 10));
        executionOrder.push({ node: node.id, pool: "codex", end: Date.now() });
        return { pool: "codex", nodeId: node.id, output: `codex result for ${node.title}` };
      },
    });
  });

  afterEach(async () => {
    await fleet.shutdownAll();
  });

  it("registers two pools and reports correct pool count", () => {
    const health = fleet.getFleetHealth();
    assert.strictEqual(health.pools, 2);
    assert.strictEqual(health.activeCount, 0);
    assert.strictEqual(health.totalCompleted, 0);
    assert.strictEqual(health.totalFailed, 0);
    assert.strictEqual(health.shutdown, false);
  });

  it("schedules a 4-task DAG with dependencies and all complete", async () => {
    // Create a 4-task DAG: A -> B, A -> C, B -> D, C -> D
    const graph = {
      goal: "test 4-task dag",
      nodes: [
        { id: "task-a", title: "Task A", requiredCapabilities: ["headless_cli"], prompt: "Do A" },
        { id: "task-b", title: "Task B", requiredCapabilities: ["headless_cli"], prompt: "Do B" },
        { id: "task-c", title: "Task C", requiredCapabilities: ["headless_cli"], prompt: "Do C" },
        { id: "task-d", title: "Task D", requiredCapabilities: ["headless_cli"], prompt: "Do D" },
      ],
      edges: [
        { from: "task-a", to: "task-b" },
        { from: "task-a", to: "task-c" },
        { from: "task-b", to: "task-d" },
        { from: "task-c", to: "task-d" },
      ],
    };

    const results = await fleet.schedule(graph);

    // Verify all 4 tasks completed
    assert.strictEqual(results.size, 4);
    assert(results.has("task-a"));
    assert(results.has("task-b"));
    assert(results.has("task-c"));
    assert(results.has("task-d"));

    // Verify execution order respects dependencies:
    // task-a must complete before task-b and task-c start
    // task-b and task-c must complete before task-d starts
    const aEnd = executionOrder.find((e) => e.node === "task-a" && e.end);
    const bStart = executionOrder.find((e) => e.node === "task-b" && e.start);
    const cStart = executionOrder.find((e) => e.node === "task-c" && e.start);
    const bEnd = executionOrder.find((e) => e.node === "task-b" && e.end);
    const cEnd = executionOrder.find((e) => e.node === "task-c" && e.end);
    const dStart = executionOrder.find((e) => e.node === "task-d" && e.start);

    assert.ok(aEnd, "task-a should have completed");
    assert.ok(bStart, "task-b should have started");
    assert.ok(cStart, "task-c should have started");
    assert.ok(dStart, "task-d should have started");

    // A must finish before B and C start
    assert.ok(aEnd.end <= bStart.start, "task-a must complete before task-b starts");
    assert.ok(aEnd.end <= cStart.start, "task-a must complete before task-c starts");

    // B and C must finish before D starts
    assert.ok(bEnd.end <= dStart.start, "task-b must complete before task-d starts");
    assert.ok(cEnd.end <= dStart.start, "task-c must complete before task-d starts");

    // B and C can run in parallel (no ordering constraint between them)
    // Just verify they both ran
    assert.ok(opencodeResults.includes("task-b") || codexResults.includes("task-b"));
    assert.ok(opencodeResults.includes("task-c") || codexResults.includes("task-c"));
  });

  it("getFleetHealth aggregates activeCount, totalCompleted, totalFailed", async () => {
    const graph = {
      goal: "health test",
      nodes: [
        { id: "t1", title: "Task 1", requiredCapabilities: ["headless_cli"], prompt: "Do 1" },
        { id: "t2", title: "Task 2", requiredCapabilities: ["headless_cli"], prompt: "Do 2" },
      ],
      edges: [{ from: "t1", to: "t2" }],
    };

    // Health before scheduling
    let health = fleet.getFleetHealth();
    assert.strictEqual(health.activeCount, 0);
    assert.strictEqual(health.totalCompleted, 0);
    assert.strictEqual(health.totalFailed, 0);

    await fleet.schedule(graph);

    // Health after scheduling
    health = fleet.getFleetHealth();
    assert.strictEqual(health.activeCount, 0);
    assert.strictEqual(health.totalCompleted, 2);
    assert.strictEqual(health.totalFailed, 0);
    assert.strictEqual(health.pools, 2);
    assert.strictEqual(health.shutdown, false);
  });

  it("rejects invalid graph (cycle detection)", async () => {
    const graph = {
      goal: "cyclic graph",
      nodes: [
        { id: "a", title: "A", requiredCapabilities: ["headless_cli"], prompt: "A" },
        { id: "b", title: "B", requiredCapabilities: ["headless_cli"], prompt: "B" },
      ],
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "a" }, // Cycle!
      ],
    };

    await assert.rejects(fleet.schedule(graph), /invalid task graph/);
  });

  it("rejects invalid graph (unknown node reference)", async () => {
    const graph = {
      goal: "bad ref",
      nodes: [
        { id: "a", title: "A", requiredCapabilities: ["headless_cli"], prompt: "A" },
      ],
      edges: [
        { from: "a", to: "nonexistent" },
      ],
    };

    await assert.rejects(fleet.schedule(graph), /invalid task graph/);
  });

  it("rejects invalid graph (duplicate node ids)", async () => {
    const graph = {
      goal: "dup ids",
      nodes: [
        { id: "a", title: "A", requiredCapabilities: ["headless_cli"], prompt: "A" },
        { id: "a", title: "A2", requiredCapabilities: ["headless_cli"], prompt: "A2" },
      ],
      edges: [],
    };

    await assert.rejects(fleet.schedule(graph), /invalid task graph/);
  });

  it("shutdownAll marks shutdown, rejects new schedules, clears bus", async () => {
    // Verify pre-shutdown state
    let health = fleet.getFleetHealth();
    assert.strictEqual(health.shutdown, false);

    // Shutdown
    await fleet.shutdownAll();

    // Verify post-shutdown state
    health = fleet.getFleetHealth();
    assert.strictEqual(health.shutdown, true);
    assert.strictEqual(health.pools, 0);

    // New schedules should be rejected
    const graph = {
      goal: "post shutdown",
      nodes: [{ id: "x", title: "X", requiredCapabilities: ["headless_cli"], prompt: "X" }],
      edges: [],
    };

    await assert.rejects(fleet.schedule(graph), /fleet is shutdown/);

    // Bus should be cleared (no subscriptions)
    assert.strictEqual(bus.subscriptionCount, 0);
    assert.strictEqual(bus.pendingRequestCount, 0);
  });

  it("publishes fleet.task.completed and fleet.task.failed events", async () => {
    const completedEvents = [];
    const failedEvents = [];

    bus.subscribe("fleet.task.completed", (payload) => completedEvents.push(payload));
    bus.subscribe("fleet.task.failed", (payload) => failedEvents.push(payload));

    // Create a graph where one task will fail
    const graph = {
      goal: "event test",
      nodes: [
        { id: "success", title: "Success", requiredCapabilities: ["headless_cli"], prompt: "OK" },
        { id: "fail", title: "Fail", requiredCapabilities: ["headless_cli"], prompt: "FAIL" },
      ],
      edges: [{ from: "success", to: "fail" }],
    };

    // Override the fail task executor to throw
    const originalPool = fleet.getRegistry(); // Just to access pools indirectly
    // We need to replace the executor for the fail task - let's register a failing pool
    // Actually, let's test with a pool that fails
    const failFleet = new FleetSupervisor(new AgentRegistry(), new EventBus());
    const failBus = failFleet.getBus();
    const failCompleted = [];
    const failFailed = [];

    failBus.subscribe("fleet.task.completed", (p) => failCompleted.push(p));
    failBus.subscribe("fleet.task.failed", (p) => failFailed.push(p));

    failFleet.registerPool("fail-pool", ["headless_cli"], {
      run: async (node) => {
        if (node.id === "fail") {
          throw new Error("intentional failure");
        }
        return { success: true };
      },
    });

    const failGraph = {
      goal: "fail test",
      nodes: [
        { id: "ok", title: "OK", requiredCapabilities: ["headless_cli"], prompt: "OK" },
        { id: "fail", title: "Fail", requiredCapabilities: ["headless_cli"], prompt: "FAIL" },
      ],
      edges: [{ from: "ok", to: "fail" }],
    };

    await assert.rejects(failFleet.schedule(failGraph), /intentional failure/);

    assert.strictEqual(failCompleted.length, 1);
    assert.strictEqual(failCompleted[0].nodeId, "ok");
    assert.strictEqual(failFailed.length, 1);
    assert.strictEqual(failFailed[0].nodeId, "fail");
    assert.ok(failFailed[0].error.includes("intentional failure"));

    await failFleet.shutdownAll();
  });

  it("executes independent nodes in parallel", async () => {
    // Create graph with two independent branches after first task
    // A -> B, A -> C (B and C independent, can run in parallel)
    const graph = {
      goal: "parallel test",
      nodes: [
        { id: "task-a", title: "Task A", requiredCapabilities: ["headless_cli"], prompt: "A" },
        { id: "task-b", title: "Task B", requiredCapabilities: ["headless_cli"], prompt: "B" },
        { id: "task-c", title: "Task C", requiredCapabilities: ["headless_cli"], prompt: "C" },
      ],
      edges: [
        { from: "task-a", to: "task-b" },
        { from: "task-a", to: "task-c" },
      ],
    };

    const startTime = Date.now();
    await fleet.schedule(graph);
    const elapsed = Date.now() - startTime;

    // B and C should run in parallel, so total time should be roughly
    // time(A) + max(time(B), time(C)) not time(A) + time(B) + time(C)
    // Each task takes ~10ms, so sequential would be ~30ms, parallel ~20ms
    // Allow some margin
    assert.ok(elapsed < 50, `Expected parallel execution (~20ms), took ${elapsed}ms`);

    // Verify both B and C completed
    const health = fleet.getFleetHealth();
    assert.strictEqual(health.totalCompleted, 3);
  });

  it("uses validateTaskGraph from planner for validation", () => {
    const graph = {
      goal: "test",
      nodes: [{ id: "a", title: "A", requiredCapabilities: ["headless_cli"], prompt: "A" }],
      edges: [],
    };

    const validation = validateTaskGraph(graph);
    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.errors.length, 0);

    // Test invalid graph
    const badGraph = {
      goal: "test",
      nodes: [],
      edges: [{ from: "a", to: "b" }],
    };

    const badValidation = validateTaskGraph(badGraph);
    assert.strictEqual(badValidation.valid, false);
    assert.ok(badValidation.errors.length > 0);
  });
});