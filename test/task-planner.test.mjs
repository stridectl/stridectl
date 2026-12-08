import test from "node:test";
import assert from "node:assert/strict";
import { decompose, validateTaskGraph } from "../src/runtime/planner.ts";

test("MAH-004: decompose 'refactor module X' with capabilities ['codex', 'opencode'] produces >=2 nodes + dependency edge", () => {
  const goal = "refactor module X";
  const capabilities = ["codex", "opencode"];

  const graph = decompose(goal, capabilities);

  // Check basic structure
  assert.ok(graph, "graph should be defined");
  assert.equal(graph.goal, goal);
  assert.ok(Array.isArray(graph.nodes), "nodes should be array");
  assert.ok(Array.isArray(graph.edges), "edges should be array");

  // Check >=2 nodes
  assert.ok(graph.nodes.length >= 2, `expected >=2 nodes, got ${graph.nodes.length}`);

  // Check at least one dependency edge
  assert.ok(graph.edges.length >= 1, `expected >=1 edge, got ${graph.edges.length}`);

  // Check node structure
  for (const node of graph.nodes) {
    assert.ok(node.id, "node should have id");
    assert.ok(node.title, "node should have title");
    assert.ok(Array.isArray(node.requiredCapabilities), "node should have requiredCapabilities array");
    assert.ok(node.prompt, "node should have prompt");
    // requiredCapabilities should be intersected from available capabilities
    // Since available are ['codex', 'opencode'] and templates request structured_sdk/headless_cli/json_stream,
    // the intersection will fall back to available capabilities
    assert.ok(node.requiredCapabilities.length > 0, "node should have at least one required capability");
  }

  // Check edge structure
  for (const edge of graph.edges) {
    assert.ok(edge.from, "edge should have from");
    assert.ok(edge.to, "edge should have to");
    // Edge endpoints should reference valid node IDs
    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    assert.ok(nodeIds.has(edge.from), `edge 'from' references valid node: ${edge.from}`);
    assert.ok(nodeIds.has(edge.to), `edge 'to' references valid node: ${edge.to}`);
  }

  // Verify it's a valid DAG
  const validation = validateTaskGraph(graph);
  assert.equal(validation.valid, true, `graph should be valid DAG: ${validation.errors.join(", ")}`);
});

test("MAH-004: decompose empty goal throws error", () => {
  assert.throws(
    () => decompose("", ["codex", "opencode"]),
    /goal must be a non-empty string/
  );

  assert.throws(
    () => decompose("   ", ["codex", "opencode"]),
    /goal must be a non-empty string/
  );

  assert.throws(
    () => decompose(null, ["codex", "opencode"]),
    /goal must be a non-empty string/
  );

  assert.throws(
    () => decompose(undefined, ["codex", "opencode"]),
    /goal must be a non-empty string/
  );
});

test("MAH-004: validateTaskGraph detects cycles", () => {
  // Create a graph with a cycle: A -> B -> C -> A
  const cyclicGraph = {
    goal: "test cycle",
    nodes: [
      { id: "A", title: "Task A", requiredCapabilities: ["codex"], prompt: "A" },
      { id: "B", title: "Task B", requiredCapabilities: ["opencode"], prompt: "B" },
      { id: "C", title: "Task C", requiredCapabilities: ["codex"], prompt: "C" },
    ],
    edges: [
      { from: "A", to: "B" },
      { from: "B", to: "C" },
      { from: "C", to: "A" }, // Cycle!
    ],
  };

  const result = validateTaskGraph(cyclicGraph);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("cycle")), "should detect cycle");
});

test("MAH-004: validateTaskGraph detects missing node refs", () => {
  // Edge references non-existent node
  const graphMissingRef = {
    goal: "test missing ref",
    nodes: [
      { id: "A", title: "Task A", requiredCapabilities: ["codex"], prompt: "A" },
    ],
    edges: [
      { from: "A", to: "B" }, // B doesn't exist
    ],
  };

  const result = validateTaskGraph(graphMissingRef);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("unknown") && e.includes("B")), "should detect missing node ref");
});

test("MAH-004: validateTaskGraph detects duplicate node IDs", () => {
  const graphDuplicateIds = {
    goal: "test duplicate ids",
    nodes: [
      { id: "A", title: "Task A", requiredCapabilities: ["codex"], prompt: "A" },
      { id: "A", title: "Task A duplicate", requiredCapabilities: ["opencode"], prompt: "A2" },
    ],
    edges: [],
  };

  const result = validateTaskGraph(graphDuplicateIds);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("duplicate")), "should detect duplicate node id");
});

test("MAH-004: validateTaskGraph accepts valid DAG", () => {
  const validGraph = {
    goal: "valid dag",
    nodes: [
      { id: "A", title: "Task A", requiredCapabilities: ["codex"], prompt: "A" },
      { id: "B", title: "Task B", requiredCapabilities: ["opencode"], prompt: "B" },
      { id: "C", title: "Task C", requiredCapabilities: ["codex"], prompt: "C" },
    ],
    edges: [
      { from: "A", to: "B" },
      { from: "B", to: "C" },
    ],
  };

  const result = validateTaskGraph(validGraph);
  assert.equal(result.valid, true);
  assert.equal(result.errors.length, 0);
});

test("MAH-004: validateTaskGraph rejects invalid input types", () => {
  // Not an object
  let result = validateTaskGraph(null);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("object")));

  result = validateTaskGraph("not an object");
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("object")));

  // Missing nodes array
  result = validateTaskGraph({ goal: "test", nodes: "not array", edges: [] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("nodes must be an array")));

  // Missing edges array
  result = validateTaskGraph({ goal: "test", nodes: [], edges: "not array" });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("edges must be an array")));
});

test("MAH-004: decompose handles different goal types (implement, test, review)", () => {
  const capabilities = ["codex", "opencode"];

  // Implement
  const implementGraph = decompose("implement feature Y", capabilities);
  assert.ok(implementGraph.nodes.length >= 2);
  assert.ok(implementGraph.edges.length >= 1);
  assert.equal(validateTaskGraph(implementGraph).valid, true);

  // Test
  const testGraph = decompose("test module Z", capabilities);
  assert.ok(testGraph.nodes.length >= 2);
  assert.ok(testGraph.edges.length >= 1);
  assert.equal(validateTaskGraph(testGraph).valid, true);

  // Review
  const reviewGraph = decompose("review PR #123", capabilities);
  assert.ok(reviewGraph.nodes.length >= 2);
  assert.ok(reviewGraph.edges.length >= 1);
  assert.equal(validateTaskGraph(reviewGraph).valid, true);

  // Generic/unknown
  const genericGraph = decompose("do something random", capabilities);
  assert.ok(genericGraph.nodes.length >= 2);
  assert.ok(genericGraph.edges.length >= 1);
  assert.equal(validateTaskGraph(genericGraph).valid, true);
});

test("MAH-004: decompose produces deterministic output for same inputs", () => {
  const goal = "refactor module X";
  const capabilities = ["codex", "opencode"];

  const graph1 = decompose(goal, capabilities);
  const graph2 = decompose(goal, capabilities);

  // Same structure (node count, edge count)
  assert.equal(graph1.nodes.length, graph2.nodes.length);
  assert.equal(graph1.edges.length, graph2.edges.length);
  assert.equal(graph1.goal, graph2.goal);

  // Node titles should match (deterministic)
  for (let i = 0; i < graph1.nodes.length; i++) {
    assert.equal(graph1.nodes[i].title, graph2.nodes[i].title);
  }

  // Edge structure should match
  for (let i = 0; i < graph1.edges.length; i++) {
    assert.equal(graph1.edges[i].from, graph2.edges[i].from);
    assert.equal(graph1.edges[i].to, graph2.edges[i].to);
  }
});