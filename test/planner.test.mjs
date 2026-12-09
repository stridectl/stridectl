import test from "node:test";
import assert from "node:assert/strict";
import { decompose, validateTaskGraph } from "../src/runtime/planner.ts";

const POOL = ["structured_sdk", "headless_cli", "json_stream"];

const idKind = (id) => id.slice(0, id.lastIndexOf("-"));
const idHash = (id) => id.slice(id.lastIndexOf("-") + 1);

/** Template catalog: one entry per decomposition branch in planner.ts. */
const TEMPLATES = [
  {
    goal: "refactor module X",
    nodeCount: 4,
    edgeCount: 3,
    kinds: ["task-analyze", "task-implement", "task-test", "task-review"],
  },
  {
    goal: "implement feature Y",
    nodeCount: 4,
    edgeCount: 3,
    kinds: ["task-design", "task-code", "task-test", "task-review"],
  },
  {
    goal: "test module Z",
    nodeCount: 4,
    edgeCount: 3,
    kinds: ["task-plan", "task-write-tests", "task-run-tests", "task-report"],
  },
  {
    goal: "review PR #123",
    nodeCount: 3,
    edgeCount: 2,
    kinds: ["task-analyze", "task-evaluate", "task-report"],
  },
  {
    goal: "migrate database",
    nodeCount: 3,
    edgeCount: 2,
    kinds: ["task-plan", "task-execute", "task-verify"],
  },
];

const CAP_SETS = [
  POOL,
  ["structured_sdk"],
  [],
  ["headless_cli", "json_stream"],
  ["unknown_a", "unknown_b", "unknown_c"],
];

test("decompose rejects empty, whitespace-only, null and undefined goals", () => {
  for (const goal of ["", "   ", "\t\n", null, undefined]) {
    assert.throws(
      () => decompose(goal, POOL),
      /goal must be a non-empty string/,
      `expected rejection for ${JSON.stringify(goal)}`
    );
  }
});

for (const template of TEMPLATES) {
  test(`decompose(${JSON.stringify(template.goal)}) builds the expected template as a strict chain`, () => {
    const graph = decompose(template.goal, POOL);

    assert.equal(graph.goal, template.goal);
    assert.equal(graph.nodes.length, template.nodeCount);
    assert.equal(graph.edges.length, template.edgeCount);

    // One node per template step, in order, each with its own id prefix.
    assert.deepEqual(graph.nodes.map((node) => idKind(node.id)), template.kinds);

    // All ids share a single goal hash, and the ids are unique.
    const hash = idHash(graph.nodes[0].id);
    assert.match(hash, /^[a-z0-9]+$/);
    for (const node of graph.nodes) {
      assert.ok(node.id.endsWith(`-${hash}`));
    }
    assert.equal(new Set(graph.nodes.map((node) => node.id)).size, graph.nodes.length);

    // Exactly one edge between consecutive nodes, nothing else.
    assert.deepEqual(
      graph.edges,
      graph.nodes.slice(0, -1).map((node, index) => ({
        from: node.id,
        to: graph.nodes[index + 1].id,
      }))
    );

    // Every node carries the shape the rest of the system expects.
    for (const node of graph.nodes) {
      assert.equal(typeof node.title, "string");
      assert.ok(node.title.length > 0);
      assert.ok(node.title.includes(template.goal));
      assert.equal(typeof node.prompt, "string");
      assert.ok(node.prompt.includes(template.goal));
      assert.ok(Array.isArray(node.requiredCapabilities));
      assert.equal(node.assignedAgentId, undefined);
    }

    const validation = validateTaskGraph(graph);
    assert.deepEqual(validation, { valid: true, errors: [] });
  });
}

test("decompose trims the goal in graph.goal but preserves the original text in titles and prompts", () => {
  const goal = "   Refactor   Service   ";
  const graph = decompose(goal, POOL);

  assert.equal(graph.goal, "Refactor   Service");
  assert.equal(graph.nodes[0].title, `Analyze ${goal}`);
  assert.ok(graph.nodes[0].prompt.includes(goal));
});

test("decompose normalizes case and surrounding whitespace for id generation", () => {
  const lower = decompose("refactor   service", POOL);
  const upper = decompose("  REFACTOR   Service  ", POOL);

  assert.equal(upper.goal, "REFACTOR   Service");
  assert.equal(upper.nodes[0].id, lower.nodes[0].id);
  assert.deepEqual(
    upper.nodes.map((node) => node.id),
    lower.nodes.map((node) => node.id)
  );
  assert.notEqual(upper.nodes[0].title, lower.nodes[0].title);
});

test("decompose is deterministic: repeated calls produce an identical graph", () => {
  const first = decompose("refactor module X", POOL);
  const second = decompose("refactor module X", POOL);

  assert.deepEqual(first, second);
});

test("decompose ids depend only on the goal, not on the capability pool", () => {
  const withPool = decompose("refactor module X", POOL);
  const emptyPool = decompose("refactor module X", []);
  const narrowPool = decompose("refactor module X", ["solo"]);

  assert.deepEqual(withPool.nodes.map((node) => node.id), emptyPool.nodes.map((node) => node.id));
  assert.deepEqual(withPool.edges, emptyPool.edges);
  assert.deepEqual(narrowPool.nodes.map((node) => node.id), withPool.nodes.map((node) => node.id));
});

test("decompose gives distinct goals distinct ids", () => {
  const a = decompose("refactor module A", POOL).nodes[0].id;
  const b = decompose("refactor module B", POOL).nodes[0].id;
  const c = decompose("implement module A", POOL).nodes[0].id;

  assert.notEqual(a, b);
  assert.notEqual(a, c);
});

test("template selection uses the trimmed lowercased goal prefix", () => {
  const kinds = (goal) => decompose(goal, POOL).nodes.map((node) => idKind(node.id));

  assert.deepEqual(kinds("REFACTOR module X"), kinds("refactor module X"));
  assert.deepEqual(kinds("  review PR #1"), kinds("review PR #1"));
  assert.deepEqual(kinds("my refactor plan"), ["task-plan", "task-execute", "task-verify"]);
});

test("intersectCapabilities keeps pool order and only the requested capabilities present", () => {
  const graph = decompose("refactor module X", [
    "json_stream",
    "structured_sdk",
    "headless_cli",
    "extra",
  ]);

  // Analyze/review ask for structured_sdk + headless_cli.
  assert.deepEqual(graph.nodes[0].requiredCapabilities, ["structured_sdk", "headless_cli"]);
  assert.deepEqual(graph.nodes[3].requiredCapabilities, ["structured_sdk", "headless_cli"]);
  // Implement/test ask for headless_cli + json_stream, in pool order.
  assert.deepEqual(graph.nodes[1].requiredCapabilities, ["json_stream", "headless_cli"]);
  assert.deepEqual(graph.nodes[2].requiredCapabilities, ["json_stream", "headless_cli"]);
});

test("decompose falls back to the first two available capabilities on no match", () => {
  const graph = decompose("do something new", ["zeta", "alpha", "beta"]);

  for (const node of graph.nodes) {
    assert.deepEqual(node.requiredCapabilities, ["zeta", "alpha"]);
  }
});

test("decompose falls back with one or two available capabilities without inventing extras", () => {
  for (const caps of [["solo"], ["a", "b"]]) {
    const graph = decompose("do something new", caps);
    for (const node of graph.nodes) {
      assert.deepEqual(node.requiredCapabilities, caps);
    }
  }
});

test("decompose accepts an empty capability pool by producing empty requirement arrays", () => {
  const graph = decompose("do something new", []);

  assert.ok(graph.nodes.length >= 2);
  for (const node of graph.nodes) {
    assert.deepEqual(node.requiredCapabilities, []);
  }
  assert.deepEqual(validateTaskGraph(graph), { valid: true, errors: [] });
});

test("capability matching is case-sensitive", () => {
  const graph = decompose("do something new", ["HEADLESS_CLI"]);

  for (const node of graph.nodes) {
    assert.deepEqual(node.requiredCapabilities, ["HEADLESS_CLI"]);
    assert.ok(!node.requiredCapabilities.includes("headless_cli"));
  }
});

test("decompose never mutates the capability pool and never invents capabilities", () => {
  const caps = ["zeta", "alpha", "beta"];
  const snapshot = [...caps];

  const graph = decompose("do something new", caps);
  assert.deepEqual(caps, snapshot);

  for (const node of graph.nodes) {
    for (const capability of node.requiredCapabilities) {
      assert.ok(snapshot.includes(capability), `unexpected capability ${capability}`);
    }
  }
});

test("decomposed graphs are valid DAGs across templates and capability pools", () => {
  for (const template of TEMPLATES) {
    for (const caps of CAP_SETS) {
      const graph = decompose(template.goal, caps);
      const label = `${template.goal} / ${JSON.stringify(caps)}`;
      const validation = validateTaskGraph(graph);

      assert.deepEqual(validation, { valid: true, errors: [] }, label);
      assert.equal(validation.valid, true, label);

      const nodeIds = new Set(graph.nodes.map((node) => node.id));
      for (const edge of graph.edges) {
        assert.ok(nodeIds.has(edge.from), `${label}: unknown from ${edge.from}`);
        assert.ok(nodeIds.has(edge.to), `${label}: unknown to ${edge.to}`);
        assert.notEqual(edge.from, edge.to, `${label}: self-loop`);
      }
      assert.equal(new Set(graph.edges.map((edge) => `${edge.from}>${edge.to}`)).size, graph.edges.length);
    }
  }
});

test("validateTaskGraph accepts decomposed graphs and reports a valid result", () => {
  for (const template of TEMPLATES) {
    const graph = decompose(template.goal, POOL);
    const result = validateTaskGraph(graph);

    assert.deepEqual(result, { valid: true, errors: [] }, template.goal);
    assert.ok(Array.isArray(result.errors));
  }
});

test("validateTaskGraph accepts an empty graph, single-node graph and duplicate edges", () => {
  assert.deepEqual(validateTaskGraph({ goal: "nothing", nodes: [], edges: [] }), {
    valid: true,
    errors: [],
  });

  assert.deepEqual(validateTaskGraph({ goal: "one", nodes: [{ id: "A" }], edges: [] }), {
    valid: true,
    errors: [],
  });

  assert.deepEqual(
    validateTaskGraph({
      goal: "x",
      nodes: [{ id: "A" }, { id: "B" }],
      edges: [
        { from: "A", to: "B" },
        { from: "A", to: "B" },
      ],
    }),
    { valid: true, errors: [] }
  );
});

test("validateTaskGraph accepts diamonds, disconnected components and edge-less graphs", () => {
  assert.deepEqual(
    validateTaskGraph({
      goal: "diamond",
      nodes: [{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D" }],
      edges: [
        { from: "A", to: "B" },
        { from: "A", to: "C" },
        { from: "B", to: "D" },
        { from: "C", to: "D" },
      ],
    }),
    { valid: true, errors: [] }
  );

  assert.deepEqual(
    validateTaskGraph({
      goal: "disconnected",
      nodes: [{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D" }],
      edges: [
        { from: "A", to: "B" },
        { from: "C", to: "D" },
      ],
    }),
    { valid: true, errors: [] }
  );

  assert.deepEqual(
    validateTaskGraph({
      goal: "plain",
      nodes: [{ id: "A" }, { id: "B" }, { id: "C" }],
      edges: [],
    }),
    { valid: true, errors: [] }
  );
});

test("validateTaskGraph rejects non-object graphs", () => {
  for (const input of [null, undefined, 42, "graph", true, []]) {
    const result = validateTaskGraph(input);

    assert.equal(result.valid, false);
    assert.ok(Array.isArray(result.errors));
  }
});

test("validateTaskGraph rejects non-array or missing nodes/edges", () => {
  // Missing arrays short-circuit at the first invalid one, so only nodes is reported.
  assert.deepEqual(validateTaskGraph({ goal: "x" }), {
    valid: false,
    errors: ["graph.nodes must be an array"],
  });

  assert.deepEqual(validateTaskGraph({ goal: "x", nodes: "not array", edges: [] }), {
    valid: false,
    errors: ["graph.nodes must be an array"],
  });

  assert.deepEqual(validateTaskGraph({ goal: "x", nodes: [], edges: "not array" }), {
    valid: false,
    errors: ["graph.edges must be an array"],
  });
});

test("validateTaskGraph rejects duplicate node ids and reports the id", () => {
  const result = validateTaskGraph({
    goal: "x",
    nodes: [{ id: "A" }, { id: "A" }, { id: "B" }],
    edges: [],
  });

  assert.equal(result.valid, false);
  assert.ok(result.errors.includes("duplicate node id: A"));
  assert.equal(result.errors.filter((error) => error === "duplicate node id: A").length, 1);
});

test("validateTaskGraph rejects malformed nodes", () => {
  const result = validateTaskGraph({
    goal: "x",
    nodes: [null, "A", 42, { title: "no id" }, { id: 7 }, { id: "" }],
    edges: [],
  });

  assert.equal(result.valid, false);
  assert.equal(result.errors.filter((error) => error === "each node must be an object").length, 3);
  assert.equal(result.errors.filter((error) => error === "each node must have a string id").length, 3);
});

test("validateTaskGraph rejects malformed edges", () => {
  const result = validateTaskGraph({
    goal: "x",
    nodes: [{ id: "A" }, { id: "B" }],
    edges: [
      { from: "A" },
      { to: "B" },
      { from: 1, to: "B" },
      { from: "A", to: 2 },
      null,
      "edge",
    ],
  });

  assert.equal(result.valid, false);
  for (const expected of [
    "each edge must have a string 'to' field",
    "each edge must have a string 'from' field",
    "each edge must be an object",
  ]) {
    assert.ok(result.errors.includes(expected), `missing ${expected}`);
  }
});

test("validateTaskGraph reports edges referencing unknown nodes in either direction", () => {
  const result = validateTaskGraph({
    goal: "x",
    nodes: [{ id: "A" }],
    edges: [
      { from: "A", to: "B" },
      { from: "Z", to: "A" },
    ],
  });

  assert.equal(result.valid, false);
  assert.ok(result.errors.includes("edge references unknown 'to' node: B"));
  assert.ok(result.errors.includes("edge references unknown 'from' node: Z"));
});

test("validateTaskGraph rejects cycles of several shapes", () => {
  const threeNodeCycle = {
    goal: "x",
    nodes: [{ id: "A" }, { id: "B" }, { id: "C" }],
    edges: [
      { from: "A", to: "B" },
      { from: "B", to: "C" },
      { from: "C", to: "A" },
    ],
  };
  const twoNodeCycle = {
    goal: "x",
    nodes: [{ id: "A" }, { id: "B" }, { id: "C" }],
    edges: [
      { from: "A", to: "B" },
      { from: "B", to: "A" },
    ],
  };
  const selfLoop = {
    goal: "x",
    nodes: [{ id: "A" }],
    edges: [{ from: "A", to: "A" }],
  };

  for (const graph of [threeNodeCycle, twoNodeCycle, selfLoop]) {
    const result = validateTaskGraph(graph);

    assert.equal(result.valid, false);
    assert.deepEqual(result.errors, ["graph contains a cycle (not a valid DAG)"]);
  }
});

test("validateTaskGraph accumulates multiple structural errors without short-circuiting", () => {
  const result = validateTaskGraph({
    goal: "x",
    nodes: [{ id: "A" }, { id: "A" }, { id: "B" }],
    edges: [
      { from: "A", to: "B" },
      { from: "NOPE", to: "A" },
    ],
  });

  assert.equal(result.valid, false);
  assert.ok(result.errors.includes("duplicate node id: A"));
  assert.ok(result.errors.includes("edge references unknown 'from' node: NOPE"));
  assert.equal(result.errors.length, 2);
});

test("validateTaskGraph does not mutate the graph it validates", () => {
  const graph = decompose("refactor module X", POOL);
  const snapshot = structuredClone(graph);

  const result = validateTaskGraph(graph);

  assert.deepEqual(result, { valid: true, errors: [] });
  assert.deepEqual(graph, snapshot);
});