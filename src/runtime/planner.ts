/**
 * Multi-Agent Headless Architecture — Task Decomposition & Dependency Graph (MAH-004).
 *
 * Pure, deterministic task planner with DAG validation. No LLM calls, no external dependencies.
 */

export interface TaskNode {
  /** Unique identifier for the task node. */
  id: string;
  /** Human-readable title for the task. */
  title: string;
  /** Required capabilities this task needs (subset of availableCapabilities). */
  requiredCapabilities: string[];
  /** Prompt/instructions for the agent executing this task. */
  prompt: string;
  /** Optional agent ID assigned to this task. */
  assignedAgentId?: string;
}

export interface DepEdge {
  /** Source task node ID (dependency). */
  from: string;
  /** Target task node ID (depends on source). */
  to: string;
}

export interface TaskGraph {
  /** High-level goal being decomposed. */
  goal: string;
  /** Task nodes in the decomposition. */
  nodes: TaskNode[];
  /** Dependency edges forming a DAG. */
  edges: DepEdge[];
}

/**
 * Deterministic template-based task decomposition.
 * Maps high-level goals to ordered task nodes with capability requirements and dependency edges.
 *
 * @param goal - High-level goal (e.g., "refactor module X", "implement feature Y")
 * @param availableCapabilities - Capabilities available in the agent pool
 * @returns TaskGraph with nodes and dependency edges
 * @throws Error if goal is empty or whitespace-only
 */
function stableGoalHash(normalizedGoal: string): string {
  let hash = 2166136261;
  for (let i = 0; i < normalizedGoal.length; i++) {
    hash ^= normalizedGoal.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function decompose(goal: string, availableCapabilities: string[]): TaskGraph {
  // Validate non-empty goal
  if (!goal || typeof goal !== "string" || goal.trim() === "") {
    throw new Error("goal must be a non-empty string");
  }

  const normalizedGoal = goal.trim().toLowerCase();
  const caps = [...availableCapabilities];
  const timestamp = stableGoalHash(normalizedGoal);

  // Deterministic decomposition templates based on goal keywords
  let nodes: TaskNode[] = [];
  let edges: DepEdge[] = [];

  if (normalizedGoal.startsWith("refactor")) {
    // Refactor: analyze -> implement changes -> test -> review
    nodes = [
      {
        id: `task-analyze-${timestamp}`,
        title: `Analyze ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Analyze the codebase to understand the current structure of ${goal}. Identify areas needing refactoring, dependencies, and potential risks.`,
      },
      {
        id: `task-implement-${timestamp}`,
        title: `Implement refactoring for ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli", "json_stream"]),
        prompt: `Implement the refactoring changes for ${goal} based on the analysis. Apply best practices and maintain backward compatibility where possible.`,
      },
      {
        id: `task-test-${timestamp}`,
        title: `Test refactored ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli", "json_stream"]),
        prompt: `Run tests to verify the refactored ${goal} works correctly. Ensure all existing tests pass and add regression tests if needed.`,
      },
      {
        id: `task-review-${timestamp}`,
        title: `Review refactored ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Review the refactored ${goal} for code quality, adherence to patterns, and completeness. Approve or request changes.`,
      },
    ];
    edges = [
      { from: nodes[0].id, to: nodes[1].id },
      { from: nodes[1].id, to: nodes[2].id },
      { from: nodes[2].id, to: nodes[3].id },
    ];
  } else if (normalizedGoal.startsWith("implement")) {
    // Implement: design -> code -> test -> review
    nodes = [
      {
        id: `task-design-${timestamp}`,
        title: `Design ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Design the implementation approach for ${goal}. Define interfaces, data structures, and integration points.`,
      },
      {
        id: `task-code-${timestamp}`,
        title: `Code ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli", "json_stream"]),
        prompt: `Implement the code for ${goal} following the design. Write clean, maintainable code with appropriate error handling.`,
      },
      {
        id: `task-test-${timestamp}`,
        title: `Test ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli", "json_stream"]),
        prompt: `Write and run tests for ${goal}. Cover happy paths, edge cases, and error conditions.`,
      },
      {
        id: `task-review-${timestamp}`,
        title: `Review ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Review the implementation of ${goal} for correctness, style, and completeness.`,
      },
    ];
    edges = [
      { from: nodes[0].id, to: nodes[1].id },
      { from: nodes[1].id, to: nodes[2].id },
      { from: nodes[2].id, to: nodes[3].id },
    ];
  } else if (normalizedGoal.startsWith("test")) {
    // Test: plan -> write tests -> run -> report
    nodes = [
      {
        id: `task-plan-${timestamp}`,
        title: `Plan tests for ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Create a test plan for ${goal}. Identify test scenarios, coverage targets, and required test infrastructure.`,
      },
      {
        id: `task-write-tests-${timestamp}`,
        title: `Write tests for ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli", "json_stream"]),
        prompt: `Implement the test cases for ${goal} based on the test plan. Include unit, integration, and edge case tests.`,
      },
      {
        id: `task-run-tests-${timestamp}`,
        title: `Run tests for ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli", "json_stream"]),
        prompt: `Execute the test suite for ${goal}. Collect results, identify failures, and measure coverage.`,
      },
      {
        id: `task-report-${timestamp}`,
        title: `Report test results for ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Generate a test report for ${goal} summarizing pass/fail status, coverage, and any blockers.`,
      },
    ];
    edges = [
      { from: nodes[0].id, to: nodes[1].id },
      { from: nodes[1].id, to: nodes[2].id },
      { from: nodes[2].id, to: nodes[3].id },
    ];
  } else if (normalizedGoal.startsWith("review")) {
    // Review: analyze -> evaluate -> report
    nodes = [
      {
        id: `task-analyze-${timestamp}`,
        title: `Analyze ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Analyze ${goal} for code quality, architecture, security, and maintainability concerns.`,
      },
      {
        id: `task-evaluate-${timestamp}`,
        title: `Evaluate ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Evaluate findings from analysis of ${goal}. Prioritize issues by severity and impact.`,
      },
      {
        id: `task-report-${timestamp}`,
        title: `Report review of ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Produce a review report for ${goal} with findings, recommendations, and approval decision.`,
      },
    ];
    edges = [
      { from: nodes[0].id, to: nodes[1].id },
      { from: nodes[1].id, to: nodes[2].id },
    ];
  } else {
    // Generic fallback: plan -> execute -> verify
    nodes = [
      {
        id: `task-plan-${timestamp}`,
        title: `Plan ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["structured_sdk", "headless_cli"]),
        prompt: `Create a plan to achieve ${goal}. Break down into actionable steps with success criteria.`,
      },
      {
        id: `task-execute-${timestamp}`,
        title: `Execute ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli", "json_stream"]),
        prompt: `Execute the plan for ${goal}. Implement the necessary changes or actions.`,
      },
      {
        id: `task-verify-${timestamp}`,
        title: `Verify ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli", "json_stream"]),
        prompt: `Verify that ${goal} has been achieved correctly. Run validation checks and confirm success criteria.`,
      },
    ];
    edges = [
      { from: nodes[0].id, to: nodes[1].id },
      { from: nodes[1].id, to: nodes[2].id },
    ];
  }

  // Ensure we always have at least 2 nodes
  if (nodes.length < 2) {
    nodes = [
      {
        id: `task-1-${timestamp}`,
        title: `Step 1: ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli"]),
        prompt: `First step for ${goal}.`,
      },
      {
        id: `task-2-${timestamp}`,
        title: `Step 2: ${goal}`,
        requiredCapabilities: intersectCapabilities(caps, ["headless_cli"]),
        prompt: `Second step for ${goal}, depends on step 1.`,
      },
    ];
    edges = [{ from: nodes[0].id, to: nodes[1].id }];
  }

  return {
    goal: goal.trim(),
    nodes,
    edges,
  };
}

/**
 * Intersect requested capabilities with available capabilities.
 * Returns available capabilities that match requested ones, or all available if none match.
 */
function intersectCapabilities(available: string[], requested: string[]): string[] {
  const matched = available.filter((cap) => requested.includes(cap));
  return matched.length > 0 ? matched : available.slice(0, Math.min(2, available.length));
}

/**
 * Validates a TaskGraph for structural correctness.
 * Checks: unique node IDs, valid edge endpoints, acyclic DAG (topological sort).
 *
 * @param graph - TaskGraph to validate
 * @returns { valid: boolean, errors: string[] }
 */
export function validateTaskGraph(graph: TaskGraph): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!graph || typeof graph !== "object") {
    errors.push("graph must be an object");
    return { valid: false, errors };
  }

  if (!Array.isArray(graph.nodes)) {
    errors.push("graph.nodes must be an array");
    return { valid: false, errors };
  }

  if (!Array.isArray(graph.edges)) {
    errors.push("graph.edges must be an array");
    return { valid: false, errors };
  }

  // Check unique node IDs
  const nodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (!node || typeof node !== "object") {
      errors.push("each node must be an object");
      continue;
    }
    if (!node.id || typeof node.id !== "string") {
      errors.push("each node must have a string id");
      continue;
    }
    if (nodeIds.has(node.id)) {
      errors.push(`duplicate node id: ${node.id}`);
    }
    nodeIds.add(node.id);
  }

  // Check edge endpoints reference valid nodes
  for (const edge of graph.edges) {
    if (!edge || typeof edge !== "object") {
      errors.push("each edge must be an object");
      continue;
    }
    if (!edge.from || typeof edge.from !== "string") {
      errors.push("each edge must have a string 'from' field");
      continue;
    }
    if (!edge.to || typeof edge.to !== "string") {
      errors.push("each edge must have a string 'to' field");
      continue;
    }
    if (!nodeIds.has(edge.from)) {
      errors.push(`edge references unknown 'from' node: ${edge.from}`);
    }
    if (!nodeIds.has(edge.to)) {
      errors.push(`edge references unknown 'to' node: ${edge.to}`);
    }
  }

  // Check for cycles using Kahn's algorithm (topological sort)
  if (errors.length === 0) {
    const hasCycle = detectCycle(graph.nodes, graph.edges);
    if (hasCycle) {
      errors.push("graph contains a cycle (not a valid DAG)");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Detects cycles in a directed graph using Kahn's algorithm.
 * Returns true if a cycle exists, false if the graph is a valid DAG.
 */
function detectCycle(nodes: TaskNode[], edges: DepEdge[]): boolean {
  const nodeIds = nodes.map((n) => n.id);
  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  // Initialize
  for (const id of nodeIds) {
    adj.set(id, []);
    inDegree.set(id, 0);
  }

  // Build adjacency list and in-degree counts
  for (const edge of edges) {
    const fromList = adj.get(edge.from);
    if (fromList) {
      fromList.push(edge.to);
    }
    const currentInDegree = inDegree.get(edge.to) ?? 0;
    inDegree.set(edge.to, currentInDegree + 1);
  }

  // Kahn's algorithm: find nodes with in-degree 0
  const queue: string[] = [];
  for (const [id, degree] of inDegree.entries()) {
    if (degree === 0) {
      queue.push(id);
    }
  }

  let processed = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    processed++;

    const neighbors = adj.get(current) ?? [];
    for (const neighbor of neighbors) {
      const newDegree = (inDegree.get(neighbor) ?? 0) - 1;
      inDegree.set(neighbor, newDegree);
      if (newDegree === 0) {
        queue.push(neighbor);
      }
    }
  }

  // If we couldn't process all nodes, there's a cycle
  return processed !== nodeIds.length;
}