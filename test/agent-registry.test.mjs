import test from "node:test";
import assert from "node:assert/strict";
import { AgentRegistry, DuplicateAgentError, InvalidRegistrationError } from "../src/runtime/registry.ts";

test("MAH-001: register 3 agents with distinct capabilities", () => {
  const registry = new AgentRegistry();

  const agent1 = registry.registerAgent({
    agentId: "agent-planner-001",
    backendId: "opencode",
    capabilities: ["structured_sdk", "headless_cli"],
    status: "idle",
    metadata: { role: "planner", version: "1.0" },
  });

  const agent2 = registry.registerAgent({
    agentId: "agent-coder-002",
    backendId: "codex",
    capabilities: ["headless_cli", "json_stream"],
    status: "idle",
    metadata: { role: "coder", version: "2.0" },
  });

  const agent3 = registry.registerAgent({
    agentId: "agent-reviewer-003",
    backendId: "goose",
    capabilities: ["structured_sdk", "json_stream"],
    status: "idle",
    metadata: { role: "reviewer", version: "1.5" },
  });

  assert.equal(registry.size, 3);
  assert.equal(agent1.agentId, "agent-planner-001");
  assert.equal(agent1.backendId, "opencode");
  assert.deepEqual(agent1.capabilities, ["structured_sdk", "headless_cli"]);
  assert.equal(agent1.status, "idle");
  assert.deepEqual(agent1.metadata, { role: "planner", version: "1.0" });
  assert.ok(agent1.registeredAt);

  assert.equal(agent2.agentId, "agent-coder-002");
  assert.equal(agent2.backendId, "codex");
  assert.deepEqual(agent2.capabilities, ["headless_cli", "json_stream"]);

  assert.equal(agent3.agentId, "agent-reviewer-003");
  assert.equal(agent3.backendId, "goose");
  assert.deepEqual(agent3.capabilities, ["structured_sdk", "json_stream"]);
});

test("MAH-001: findAgents filters by capability correctly", () => {
  const registry = new AgentRegistry();

  registry.registerAgent({
    agentId: "agent-a",
    backendId: "opencode",
    capabilities: ["structured_sdk", "headless_cli"],
    status: "idle",
    metadata: {},
  });

  registry.registerAgent({
    agentId: "agent-b",
    backendId: "codex",
    capabilities: ["headless_cli", "json_stream"],
    status: "idle",
    metadata: {},
  });

  registry.registerAgent({
    agentId: "agent-c",
    backendId: "goose",
    capabilities: ["structured_sdk", "json_stream"],
    status: "idle",
    metadata: {},
  });

  const structuredSdkAgents = registry.findAgents("structured_sdk");
  assert.equal(structuredSdkAgents.length, 2);
  assert.deepEqual(structuredSdkAgents.map((a) => a.agentId).sort(), ["agent-a", "agent-c"]);

  const headlessCliAgents = registry.findAgents("headless_cli");
  assert.equal(headlessCliAgents.length, 2);
  assert.deepEqual(headlessCliAgents.map((a) => a.agentId).sort(), ["agent-a", "agent-b"]);

  const jsonStreamAgents = registry.findAgents("json_stream");
  assert.equal(jsonStreamAgents.length, 2);
  assert.deepEqual(jsonStreamAgents.map((a) => a.agentId).sort(), ["agent-b", "agent-c"]);

  // Non-existent capability returns empty array
  const unknownAgents = registry.findAgents("unknown_capability");
  assert.equal(unknownAgents.length, 0);
});

test("MAH-001: getAgent returns copy of entry or undefined", () => {
  const registry = new AgentRegistry();

  registry.registerAgent({
    agentId: "agent-test",
    backendId: "opencode",
    capabilities: ["structured_sdk"],
    status: "idle",
    metadata: { key: "value" },
  });

  const found = registry.getAgent("agent-test");
  assert.ok(found !== undefined);
  if (found) {
    assert.equal(found.agentId, "agent-test");
    assert.deepEqual(found.capabilities, ["structured_sdk"]);
    assert.deepEqual(found.metadata, { key: "value" });

    // Verify it's a copy (mutating returned object doesn't affect registry)
    found.metadata.key = "mutated";
    const fresh = registry.getAgent("agent-test");
    assert.ok(fresh !== undefined);
    if (fresh) {
      assert.deepEqual(fresh.metadata, { key: "value" });
    }
  }

  // Unknown agent returns undefined
  assert.equal(registry.getAgent("unknown-agent"), undefined);
});

test("MAH-001: listAgents returns copies of all agents", () => {
  const registry = new AgentRegistry();

  registry.registerAgent({
    agentId: "agent-1",
    backendId: "opencode",
    capabilities: ["structured_sdk"],
    status: "idle",
    metadata: {},
  });

  registry.registerAgent({
    agentId: "agent-2",
    backendId: "codex",
    capabilities: ["headless_cli"],
    status: "running",
    metadata: {},
  });

  const all = registry.listAgents();
  assert.equal(all.length, 2);
  assert.deepEqual(all.map((a) => a.agentId).sort(), ["agent-1", "agent-2"]);

  // Verify copies (mutating doesn't affect registry)
  all[0].status = "terminated";
  const fresh = registry.listAgents();
  const agent1Fresh = fresh.find((a) => a.agentId === "agent-1");
  assert.ok(agent1Fresh !== undefined);
  if (agent1Fresh) {
    assert.equal(agent1Fresh.status, "idle");
  }
});

test("MAH-001: unregisterAgent removes agent cleanly", () => {
  const registry = new AgentRegistry();

  registry.registerAgent({
    agentId: "agent-to-remove",
    backendId: "opencode",
    capabilities: ["structured_sdk"],
    status: "idle",
    metadata: {},
  });

  registry.registerAgent({
    agentId: "agent-to-keep",
    backendId: "codex",
    capabilities: ["headless_cli"],
    status: "idle",
    metadata: {},
  });

  assert.equal(registry.size, 2);

  const removed = registry.unregisterAgent("agent-to-remove");
  assert.equal(removed, true);
  assert.equal(registry.size, 1);
  assert.equal(registry.getAgent("agent-to-remove"), undefined);
  assert.ok(registry.getAgent("agent-to-keep"));

  // Unregistering non-existent agent returns false
  const notRemoved = registry.unregisterAgent("non-existent");
  assert.equal(notRemoved, false);
  assert.equal(registry.size, 1);
});

test("MAH-001: duplicate agentId throws DuplicateAgentError", () => {
  const registry = new AgentRegistry();

  registry.registerAgent({
    agentId: "duplicate-agent",
    backendId: "opencode",
    capabilities: ["structured_sdk"],
    status: "idle",
    metadata: {},
  });

  assert.throws(
    () =>
      registry.registerAgent({
        agentId: "duplicate-agent",
        backendId: "codex",
        capabilities: ["headless_cli"],
        status: "idle",
        metadata: {},
      }),
    DuplicateAgentError,
  );

  try {
    registry.registerAgent({
      agentId: "duplicate-agent",
      backendId: "codex",
      capabilities: ["headless_cli"],
      status: "idle",
      metadata: {},
    });
    assert.fail("Expected DuplicateAgentError");
  } catch (err) {
    assert.ok(err instanceof DuplicateAgentError);
    assert.equal(err.agentId, "duplicate-agent");
  }

  // Registry unchanged
  assert.equal(registry.size, 1);
});

test("MAH-001: invalid registration throws InvalidRegistrationError", () => {
  const registry = new AgentRegistry();

  // Empty agentId
  assert.throws(
    () =>
      registry.registerAgent({
        agentId: "",
        backendId: "opencode",
        capabilities: ["structured_sdk"],
        status: "idle",
        metadata: {},
      }),
    InvalidRegistrationError,
  );

  // Whitespace-only agentId
  assert.throws(
    () =>
      registry.registerAgent({
        agentId: "   ",
        backendId: "opencode",
        capabilities: ["structured_sdk"],
        status: "idle",
        metadata: {},
      }),
    InvalidRegistrationError,
  );

  // Empty backendId
  assert.throws(
    () =>
      registry.registerAgent({
        agentId: "valid-agent",
        backendId: "",
        capabilities: ["structured_sdk"],
        status: "idle",
        metadata: {},
      }),
    InvalidRegistrationError,
  );

  // Invalid capabilities (not an array)
  assert.throws(
    () =>
      registry.registerAgent({
        agentId: "valid-agent",
        backendId: "opencode",
        capabilities: "not-an-array",
        status: "idle",
        metadata: {},
      }),
    InvalidRegistrationError,
  );

  // Invalid status
  assert.throws(
    () =>
      registry.registerAgent({
        agentId: "valid-agent",
        backendId: "opencode",
        capabilities: ["structured_sdk"],
        status: "invalid-status",
        metadata: {},
      }),
    InvalidRegistrationError,
  );

  // Null metadata
  assert.throws(
    () =>
      registry.registerAgent({
        agentId: "valid-agent",
        backendId: "opencode",
        capabilities: ["structured_sdk"],
        status: "idle",
        metadata: null,
      }),
    InvalidRegistrationError,
  );

  // Registry remains empty after all failed attempts
  assert.equal(registry.size, 0);
});

test("MAH-001: registeredAt timestamp is set on registration", () => {
  const registry = new AgentRegistry();
  const before = new Date().toISOString();

  const entry = registry.registerAgent({
    agentId: "timestamp-test",
    backendId: "opencode",
    capabilities: ["structured_sdk"],
    status: "idle",
    metadata: {},
  });

  const after = new Date().toISOString();

  assert.ok(entry.registeredAt >= before);
  assert.ok(entry.registeredAt <= after);
});
