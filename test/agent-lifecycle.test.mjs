import test from "node:test";
import assert from "node:assert/strict";
import { AgentLifecycleManager, handleAgentCli } from "../src/runtime/agent-lifecycle.ts";
import { EventBus } from "../src/runtime/bus.ts";
import { AgentRegistry } from "../src/runtime/registry.ts";
import {
  buildInternalAgent,
  buildLogEntry,
  buildSpawnRegistryEntry,
  buildTransitionRegistryEntry,
  classifyAgentCliError,
  evaluateTransition,
  filterManagedAgents,
  formatAgentListLine,
  formatAgentLogLine,
  formatLifecycleAgent,
  formatSpawnedAgent,
  InvalidSpawnSpecError,
  AgentNotFoundError,
  InvalidStateTransitionError,
  parseListArgs,
  parseLogsArgs,
  parseSpawnArgs,
  recentLogs,
  registryStatusForState,
  resolveSpawnAgentId,
  toManagedAgent,
  validateSpawnSpec,
} from "../src/runtime/agent-lifecycle-core.ts";

test("STRIDECTL-LIFECYCLE-CORE-001: spawn validation and identity are pure", () => {
  assert.throws(() => validateSpawnSpec({ name: "", role: "r" }), InvalidSpawnSpecError);
  assert.throws(() => validateSpawnSpec({ name: "n", role: "  " }), /invalid_spawn_spec:role:/);
  assert.throws(() => validateSpawnSpec({ name: "n", role: "r", capabilities: "x" }), /invalid_spawn_spec:capabilities:/);
  assert.throws(() => validateSpawnSpec({ name: "n", role: "r", metadata: null }), /invalid_spawn_spec:metadata:/);
  validateSpawnSpec({ name: "n", role: "r", capabilities: [], metadata: {} });

  assert.equal(resolveSpawnAgentId({ name: "n", role: "r", id: " given " }, [], "gen"), "given");
  assert.equal(resolveSpawnAgentId({ name: "n", role: "r" }, [], "gen"), "gen");
  assert.equal(resolveSpawnAgentId({ name: "n", role: "r", id: "  " }, [], "gen"), "gen");
  assert.throws(() => resolveSpawnAgentId({ name: "n", role: "r", id: "x" }, ["x"], "gen"), /already exists/);

  const internal = buildInternalAgent({
    agentId: "a1",
    spec: { name: " Name ", role: " coder ", capabilities: [" a ", "", "b"], metadata: { k: 1 } },
    nowIso: "T0",
  });
  assert.equal(internal.name, "Name");
  assert.deepEqual(internal.capabilities, ["a", "b"]);
  assert.equal(internal.createdAt, "T0");
  assert.deepEqual(internal.logs, []);
  internal.metadata.k = 2;
  const managed = toManagedAgent(internal);
  assert.equal("logs" in managed, false);
  assert.equal(managed.id, "a1");
});

test("STRIDECTL-LIFECYCLE-CORE-001: transition guards encode historical rules", () => {
  assert.deepEqual(evaluateTransition({ currentState: undefined, toState: "paused" }), { kind: "not_found" });
  assert.deepEqual(
    evaluateTransition({ currentState: "terminated", toState: "running" }),
    { kind: "invalid", fromState: "terminated", toState: "running" }
  );
  assert.deepEqual(evaluateTransition({ currentState: "terminated", toState: "terminated" }), { kind: "idempotent" });
  // Same-state non-terminated still applies (historical fall-through).
  assert.deepEqual(
    evaluateTransition({ currentState: "running", toState: "running" }),
    { kind: "apply", fromState: "running", toState: "running" }
  );
  assert.deepEqual(
    evaluateTransition({ currentState: "paused", toState: "paused", requiredFrom: "running" }),
    { kind: "invalid", fromState: "paused", toState: "paused" }
  );
  assert.deepEqual(
    evaluateTransition({ currentState: "running", toState: "paused", requiredFrom: "running" }),
    { kind: "apply", fromState: "running", toState: "paused" }
  );
  assert.equal(registryStatusForState("running"), "running");
  assert.equal(registryStatusForState("paused"), "paused");
  assert.equal(registryStatusForState("terminated"), "terminated");

  const entry = buildSpawnRegistryEntry(buildInternalAgent({
    agentId: "a9", spec: { name: "N", role: "R", metadata: { x: 1 } }, nowIso: "T",
  }));
  assert.equal(entry.agentId, "a9");
  assert.equal(entry.backendId, "opencode");
  assert.deepEqual(entry.metadata, { x: 1, name: "N", role: "R" });
  const transitioned = buildTransitionRegistryEntry(
    { status: "running", metadata: { a: 1 } },
    { metadata: { b: 2 } },
    "paused"
  );
  assert.equal(transitioned.status, "paused");
  assert.deepEqual(transitioned.metadata, { a: 1, b: 2 });
});

test("STRIDECTL-LIFECYCLE-CORE-001: log/list decisions and CLI parsing are pure", () => {
  const e1 = buildLogEntry({ agentId: "a", level: "info", event: "spawn", timestampIso: "T1" });
  const e2 = buildLogEntry({ agentId: "a", level: "warn", event: "pause", detail: { x: 1 }, timestampIso: "T2" });
  assert.deepEqual(recentLogs([e1, e2]), [e2, e1]);
  assert.deepEqual(recentLogs([e1, e2], 1), [e2]);
  assert.deepEqual(recentLogs([e1, e2], 0), [e2, e1]);

  const agents = [
    buildInternalAgent({ agentId: "1", spec: { name: "A", role: "coder" }, nowIso: "T" }),
    buildInternalAgent({ agentId: "2", spec: { name: "B", role: "reviewer" }, nowIso: "T" }),
  ];
  assert.equal(filterManagedAgents(agents).length, 2);
  assert.equal(filterManagedAgents(agents, { role: "coder" })[0].id, "1");
  assert.equal(filterManagedAgents(agents, { state: "paused" }).length, 0);

  assert.deepEqual(parseListArgs(["--state", "running", "--json"]), {
    ok: true, filter: { state: "running" }, jsonOutput: true,
  });
  assert.equal(parseListArgs(["--state", "bogus"]).ok, false);
  assert.equal(parseListArgs(["--bogus"]).result.output, 'Error: unknown option "--bogus" for list');
  assert.deepEqual(parseSpawnArgs(["--name", "N", "--role", "R", "--cap", "a", "--cap", "b"]), {
    ok: true, spec: { name: "N", role: "R", capabilities: ["a", "b"] },
  });
  assert.equal(parseSpawnArgs(["--role", "R"]).result.output, "Error: --name is required for spawn");
  assert.equal(parseSpawnArgs(["--name", "N"]).result.output, "Error: --role is required for spawn");
  assert.deepEqual(parseLogsArgs(["a1", "--limit", "3"]), { ok: true, agentId: "a1", limit: 3, jsonOutput: false });
  assert.equal(parseLogsArgs([]).ok, false);
  assert.equal(parseLogsArgs(["a1", "--limit", "0"]).result.output, "Error: --limit must be a positive integer");
  assert.equal(parseLogsArgs(["a1", "--limit", "x"]).ok, false);

  const managed = toManagedAgent(agents[0]);
  assert.equal(formatAgentListLine(managed), "1  A  coder  running  -");
  assert.equal(formatAgentLogLine(e2), '[T2] WARN pause {"x":1}');
  assert.equal(formatLifecycleAgent("Paused", managed).output, "Paused agent: 1 (A, running)");
  assert.equal(formatSpawnedAgent(managed).output, "Spawned agent: 1 (A, coder, running)");

  assert.deepEqual(classifyAgentCliError(new AgentNotFoundError("z")), {
    exitCode: 1, output: "Error: agent not found: z",
  });
  assert.equal(classifyAgentCliError(new InvalidStateTransitionError("z", "paused", "running")).exitCode, 1);
  assert.equal(classifyAgentCliError(new InvalidSpawnSpecError("name", "must be a non-empty string")).exitCode, 2);
  assert.deepEqual(classifyAgentCliError(new Error("boom")), { exitCode: 1, output: "Error: boom" });
  assert.deepEqual(classifyAgentCliError("str"), { exitCode: 1, output: "Error: str" });
});

test("MAH-010: spawnAgent creates agent in running state with logs", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test Agent", role: "coder", capabilities: ["code", "test"] });

  assert.equal(agent.id.startsWith("agent_"), true);
  assert.equal(agent.name, "Test Agent");
  assert.equal(agent.role, "coder");
  assert.equal(agent.state, "running");
  assert.deepEqual(agent.capabilities, ["code", "test"]);
  assert.ok(agent.createdAt);
  assert.ok(agent.updatedAt);
  assert.equal(agent.createdAt, agent.updatedAt);

  const logs = manager.getAgentLogs(agent.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, "spawn");
  assert.equal(logs[0].level, "info");
  assert.equal(logs[0].agentId, agent.id);
  assert.deepEqual(logs[0].detail, { name: "Test Agent", role: "coder" });
});

test("MAH-010: spawnAgent with explicit id and metadata", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({
    id: "custom-agent-123",
    name: "Custom Agent",
    role: "planner",
    metadata: { version: "1.0", tags: ["alpha"] },
  });

  assert.equal(agent.id, "custom-agent-123");
  assert.equal(agent.name, "Custom Agent");
  assert.equal(agent.role, "planner");
  assert.deepEqual(agent.metadata, { version: "1.0", tags: ["alpha"] });
});

test("MAH-010: spawnAgent throws on invalid spec", () => {
  const manager = new AgentLifecycleManager();

  assert.throws(
    () => manager.spawnAgent({ name: "", role: "coder" }),
    (err) => err.name === "InvalidSpawnSpecError" && err.field === "name",
  );

  assert.throws(
    () => manager.spawnAgent({ name: "Test", role: "" }),
    (err) => err.name === "InvalidSpawnSpecError" && err.field === "role",
  );

  assert.throws(
    () => manager.spawnAgent({ name: "Test", role: "coder", capabilities: "not-array" }),
    (err) => err.name === "InvalidSpawnSpecError" && err.field === "capabilities",
  );

  assert.throws(
    () => manager.spawnAgent({ name: "Test", role: "coder", metadata: null }),
    (err) => err.name === "InvalidSpawnSpecError" && err.field === "metadata",
  );

  // Duplicate ID
  manager.spawnAgent({ id: "dup", name: "A", role: "r" });
  assert.throws(
    () => manager.spawnAgent({ id: "dup", name: "B", role: "r" }),
    (err) => err.name === "InvalidSpawnSpecError" && err.field === "id",
  );
});

test("MAH-010: listAgents returns all agents", () => {
  const manager = new AgentLifecycleManager();
  const a1 = manager.spawnAgent({ name: "Agent 1", role: "coder" });
  const a2 = manager.spawnAgent({ name: "Agent 2", role: "planner" });
  const a3 = manager.spawnAgent({ name: "Agent 3", role: "reviewer" });

  const all = manager.listAgents();
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((a) => a.id).sort(), [a1.id, a2.id, a3.id].sort());
});

test("MAH-010: listAgents filters by state", () => {
  const manager = new AgentLifecycleManager();
  const a1 = manager.spawnAgent({ name: "Running", role: "coder" });
  const a2 = manager.spawnAgent({ name: "Paused", role: "planner" });
  const a3 = manager.spawnAgent({ name: "Terminated", role: "reviewer" });

  manager.pauseAgent(a2.id);
  manager.terminateAgent(a3.id);

  const running = manager.listAgents({ state: "running" });
  assert.equal(running.length, 1);
  assert.equal(running[0].id, a1.id);

  const paused = manager.listAgents({ state: "paused" });
  assert.equal(paused.length, 1);
  assert.equal(paused[0].id, a2.id);

  const terminated = manager.listAgents({ state: "terminated" });
  assert.equal(terminated.length, 1);
  assert.equal(terminated[0].id, a3.id);
});

test("MAH-010: listAgents filters by role", () => {
  const manager = new AgentLifecycleManager();
  manager.spawnAgent({ name: "Coder 1", role: "coder" });
  manager.spawnAgent({ name: "Coder 2", role: "coder" });
  manager.spawnAgent({ name: "Planner", role: "planner" });

  const coders = manager.listAgents({ role: "coder" });
  assert.equal(coders.length, 2);
  assert.ok(coders.every((a) => a.role === "coder"));

  const planners = manager.listAgents({ role: "planner" });
  assert.equal(planners.length, 1);
  assert.equal(planners[0].role, "planner");
});

test("MAH-010: listAgents filters by state and role combined", () => {
  const manager = new AgentLifecycleManager();
  const a1 = manager.spawnAgent({ name: "Running Coder", role: "coder" });
  const a2 = manager.spawnAgent({ name: "Paused Coder", role: "coder" });
  manager.pauseAgent(a2.id);

  const runningCoders = manager.listAgents({ state: "running", role: "coder" });
  assert.equal(runningCoders.length, 1);
  assert.equal(runningCoders[0].id, a1.id);
});

test("MAH-010: getAgent returns agent or undefined", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const found = manager.getAgent(agent.id);
  assert.ok(found);
  assert.equal(found.id, agent.id);
  assert.equal(found.name, "Test");

  assert.equal(manager.getAgent("non-existent"), undefined);
});

test("MAH-010: pauseAgent transitions running -> paused", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const paused = manager.pauseAgent(agent.id);
  assert.equal(paused.state, "paused");
  assert.equal(paused.id, agent.id);
  assert.ok(paused.updatedAt >= agent.updatedAt);

  const logs = manager.getAgentLogs(agent.id);
  const pauseLog = logs.find((l) => l.event === "pause");
  assert.ok(pauseLog);
  assert.equal(pauseLog.level, "info");
  assert.deepEqual(pauseLog.detail, { fromState: "running", toState: "paused" });
});

test("MAH-010: pauseAgent throws on non-running agent", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  manager.pauseAgent(agent.id);
  assert.throws(
    () => manager.pauseAgent(agent.id),
    (err) => err.name === "InvalidStateTransitionError" && err.fromState === "paused" && err.toState === "paused",
  );

  manager.terminateAgent(agent.id);
  assert.throws(
    () => manager.pauseAgent(agent.id),
    (err) => err.name === "InvalidStateTransitionError" && err.fromState === "terminated" && err.toState === "paused",
  );
});

test("MAH-010: resumeAgent transitions paused -> running", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });
  manager.pauseAgent(agent.id);

  const resumed = manager.resumeAgent(agent.id);
  assert.equal(resumed.state, "running");
  assert.ok(resumed.updatedAt >= agent.updatedAt);

  const logs = manager.getAgentLogs(agent.id);
  const resumeLog = logs.find((l) => l.event === "resume");
  assert.ok(resumeLog);
  assert.deepEqual(resumeLog.detail, { fromState: "paused", toState: "running" });
});

test("MAH-010: resumeAgent throws on non-paused agent", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  assert.throws(
    () => manager.resumeAgent(agent.id),
    (err) => err.name === "InvalidStateTransitionError" && err.fromState === "running" && err.toState === "running",
  );

  manager.terminateAgent(agent.id);
  assert.throws(
    () => manager.resumeAgent(agent.id),
    (err) => err.name === "InvalidStateTransitionError" && err.fromState === "terminated" && err.toState === "running",
  );
});

test("MAH-010: terminateAgent transitions running|paused -> terminated", () => {
  const manager = new AgentLifecycleManager();
  const a1 = manager.spawnAgent({ name: "Running", role: "coder" });
  const a2 = manager.spawnAgent({ name: "Paused", role: "planner" });
  manager.pauseAgent(a2.id);

  const t1 = manager.terminateAgent(a1.id);
  assert.equal(t1.state, "terminated");

  const t2 = manager.terminateAgent(a2.id);
  assert.equal(t2.state, "terminated");

  const logs1 = manager.getAgentLogs(a1.id);
  const termLog1 = logs1.find((l) => l.event === "terminate");
  assert.ok(termLog1);
  assert.deepEqual(termLog1.detail, { fromState: "running", toState: "terminated" });

  const logs2 = manager.getAgentLogs(a2.id);
  const termLog2 = logs2.find((l) => l.event === "terminate");
  assert.ok(termLog2);
  assert.deepEqual(termLog2.detail, { fromState: "paused", toState: "terminated" });
});

test("MAH-010: terminateAgent is idempotent on already terminated agent", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });
  manager.terminateAgent(agent.id);

  const again = manager.terminateAgent(agent.id);
  assert.equal(again.state, "terminated");
  assert.equal(again.id, agent.id);

  // Should not add duplicate terminate log
  const logs = manager.getAgentLogs(agent.id);
  const termLogs = logs.filter((l) => l.event === "terminate");
  assert.equal(termLogs.length, 1);
});

test("MAH-010: terminateAgent throws on unknown agent", () => {
  const manager = new AgentLifecycleManager();
  assert.throws(
    () => manager.terminateAgent("unknown"),
    (err) => err.name === "AgentNotFoundError" && err.agentId === "unknown",
  );
});

test("MAH-010: appendLog adds custom log entries", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const entry1 = manager.appendLog(agent.id, "info", "custom_event", { key: "value" });
  assert.equal(entry1.agentId, agent.id);
  assert.equal(entry1.level, "info");
  assert.equal(entry1.event, "custom_event");
  assert.deepEqual(entry1.detail, { key: "value" });

  const entry2 = manager.appendLog(agent.id, "warn", "warning_event");
  assert.equal(entry2.level, "warn");
  assert.equal(entry2.event, "warning_event");
  assert.equal(entry2.detail, undefined);

  const entry3 = manager.appendLog(agent.id, "error", "error_event", { code: 500 });
  assert.equal(entry3.level, "error");
  assert.deepEqual(entry3.detail, { code: 500 });

  const logs = manager.getAgentLogs(agent.id);
  assert.equal(logs.length, 4); // spawn + 3 custom
  // Most recent first
  assert.equal(logs[0].event, "error_event");
  assert.equal(logs[1].event, "warning_event");
  assert.equal(logs[2].event, "custom_event");
  assert.equal(logs[3].event, "spawn");
});

test("MAH-010: appendLog throws on unknown agent", () => {
  const manager = new AgentLifecycleManager();
  assert.throws(
    () => manager.appendLog("unknown", "info", "event"),
    (err) => err.name === "AgentNotFoundError",
  );
});

test("MAH-010: getAgentLogs returns logs with limit", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  for (let i = 0; i < 5; i++) {
    manager.appendLog(agent.id, "info", `event_${i}`);
  }

  const allLogs = manager.getAgentLogs(agent.id);
  assert.equal(allLogs.length, 6); // spawn + 5 custom

  const limited = manager.getAgentLogs(agent.id, 3);
  assert.equal(limited.length, 3);
  assert.equal(limited[0].event, "event_4");
  assert.equal(limited[1].event, "event_3");
  assert.equal(limited[2].event, "event_2");
});

test("MAH-010: getAgentLogs throws on unknown agent", () => {
  const manager = new AgentLifecycleManager();
  assert.throws(
    () => manager.getAgentLogs("unknown"),
    (err) => err.name === "AgentNotFoundError",
  );
});

test("MAH-010: full lifecycle spawn -> list -> pause -> resume -> terminate -> logs", () => {
  const manager = new AgentLifecycleManager();

  // Spawn
  const agent = manager.spawnAgent({ name: "Full Cycle", role: "coder", capabilities: ["code", "test"] });
  assert.equal(agent.state, "running");

  // List
  const all = manager.listAgents();
  assert.equal(all.length, 1);
  assert.equal(all[0].id, agent.id);

  // Pause
  const paused = manager.pauseAgent(agent.id);
  assert.equal(paused.state, "paused");

  // Resume
  const resumed = manager.resumeAgent(agent.id);
  assert.equal(resumed.state, "running");

  // Terminate
  const terminated = manager.terminateAgent(agent.id);
  assert.equal(terminated.state, "terminated");

  // Logs
  const logs = manager.getAgentLogs(agent.id);
  const events = logs.map((l) => l.event);
  assert.deepEqual(events, ["terminate", "resume", "pause", "spawn"]); // Most recent first
});

test("MAH-010: EventBus integration emits lifecycle events", () => {
  const bus = new EventBus();
  const manager = new AgentLifecycleManager({ bus });
  const events = [];

  bus.subscribe("agent.lifecycle.*", (payload) => events.push(payload));

  const agent = manager.spawnAgent({ name: "Bus Test", role: "coder" });
  manager.pauseAgent(agent.id);
  manager.resumeAgent(agent.id);
  manager.terminateAgent(agent.id);

  assert.equal(events.length, 4);
  assert.equal(events[0].agent.id, agent.id);
  assert.equal(events[0].agent.state, "running");
  assert.equal(events[1].agent.state, "paused");
  assert.equal(events[2].agent.state, "running");
  assert.equal(events[3].agent.state, "terminated");
});

test("MAH-010: AgentRegistry integration syncs agent state", () => {
  const registry = new AgentRegistry();
  const manager = new AgentLifecycleManager({ registry });

  const agent = manager.spawnAgent({ name: "Registry Test", role: "coder" });
  let regEntry = registry.getAgent(agent.id);
  assert.ok(regEntry);
  assert.equal(regEntry.status, "running");

  manager.pauseAgent(agent.id);
  regEntry = registry.getAgent(agent.id);
  assert.equal(regEntry.status, "paused");

  manager.resumeAgent(agent.id);
  regEntry = registry.getAgent(agent.id);
  assert.equal(regEntry.status, "running");

  manager.terminateAgent(agent.id);
  regEntry = registry.getAgent(agent.id);
  assert.equal(regEntry.status, "terminated");
});

test("MAH-010: handleAgentCli list subcommand", () => {
  const manager = new AgentLifecycleManager();
  manager.spawnAgent({ name: "Agent 1", role: "coder" });
  manager.spawnAgent({ name: "Agent 2", role: "planner" });

  const result = handleAgentCli(["list"], manager);
  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes("Agent 1"));
  assert.ok(result.output.includes("Agent 2"));
  assert.equal(result.data.length, 2);
});

test("MAH-010: handleAgentCli list with --state filter", () => {
  const manager = new AgentLifecycleManager();
  const a1 = manager.spawnAgent({ name: "Running", role: "coder" });
  const a2 = manager.spawnAgent({ name: "Paused", role: "planner" });
  manager.pauseAgent(a2.id);

  const result = handleAgentCli(["list", "--state", "paused"], manager);
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.length, 1);
  assert.equal(result.data[0].id, a2.id);
});

test("MAH-010: handleAgentCli list with --role filter", () => {
  const manager = new AgentLifecycleManager();
  manager.spawnAgent({ name: "Coder", role: "coder" });
  manager.spawnAgent({ name: "Planner", role: "planner" });

  const result = handleAgentCli(["list", "--role", "coder"], manager);
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.length, 1);
  assert.equal(result.data[0].role, "coder");
});

test("MAH-010: handleAgentCli list with --json", () => {
  const manager = new AgentLifecycleManager();
  manager.spawnAgent({ name: "Test", role: "coder" });

  const result = handleAgentCli(["list", "--json"], manager);
  assert.equal(result.exitCode, 0);
  const parsed = JSON.parse(result.output);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, "Test");
});

test("MAH-010: handleAgentCli list invalid state", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["list", "--state", "invalid"], manager);
  assert.equal(result.exitCode, 2);
  assert.ok(result.output.includes("invalid state"));
});

test("MAH-010: handleAgentCli spawn subcommand", () => {
  const manager = new AgentLifecycleManager();

  const result = handleAgentCli(["spawn", "--name", "New Agent", "--role", "coder", "--cap", "code", "--cap", "test"], manager);
  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes("Spawned agent"));
  assert.equal(result.data.name, "New Agent");
  assert.equal(result.data.role, "coder");
  assert.deepEqual(result.data.capabilities, ["code", "test"]);
});

test("MAH-010: handleAgentCli spawn with explicit --id", () => {
  const manager = new AgentLifecycleManager();

  const result = handleAgentCli(["spawn", "--id", "explicit-123", "--name", "Named", "--role", "planner"], manager);
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.id, "explicit-123");
});

test("MAH-010: handleAgentCli spawn missing --name", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["spawn", "--role", "coder"], manager);
  assert.equal(result.exitCode, 2);
  assert.ok(result.output.includes("--name is required"));
});

test("MAH-010: handleAgentCli spawn missing --role", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["spawn", "--name", "Test"], manager);
  assert.equal(result.exitCode, 2);
  assert.ok(result.output.includes("--role is required"));
});

test("MAH-010: handleAgentCli spawn duplicate id", () => {
  const manager = new AgentLifecycleManager();
  handleAgentCli(["spawn", "--id", "dup", "--name", "A", "--role", "r"], manager);
  const result = handleAgentCli(["spawn", "--id", "dup", "--name", "B", "--role", "r"], manager);
  assert.equal(result.exitCode, 2);
  assert.ok(result.output.includes("already exists"));
});

test("MAH-010: handleAgentCli pause subcommand", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const result = handleAgentCli(["pause", agent.id], manager);
  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes("Paused agent"));
  assert.equal(result.data.state, "paused");
});

test("MAH-010: handleAgentCli pause unknown agent", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["pause", "unknown"], manager);
  assert.equal(result.exitCode, 1);
  assert.ok(result.output.includes("agent not found"));
});

test("MAH-010: handleAgentCli pause non-running agent", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });
  manager.pauseAgent(agent.id);

  const result = handleAgentCli(["pause", agent.id], manager);
  assert.equal(result.exitCode, 1);
  assert.ok(result.output.includes("invalid state transition"));
});

test("MAH-010: handleAgentCli resume subcommand", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });
  manager.pauseAgent(agent.id);

  const result = handleAgentCli(["resume", agent.id], manager);
  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes("Resumed agent"));
  assert.equal(result.data.state, "running");
});

test("MAH-010: handleAgentCli resume unknown agent", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["resume", "unknown"], manager);
  assert.equal(result.exitCode, 1);
  assert.ok(result.output.includes("agent not found"));
});

test("MAH-010: handleAgentCli resume non-paused agent", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const result = handleAgentCli(["resume", agent.id], manager);
  assert.equal(result.exitCode, 1);
  assert.ok(result.output.includes("invalid state transition"));
});

test("MAH-010: handleAgentCli terminate subcommand", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const result = handleAgentCli(["terminate", agent.id], manager);
  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes("Terminated agent"));
  assert.equal(result.data.state, "terminated");
});

test("MAH-010: handleAgentCli terminate unknown agent", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["terminate", "unknown"], manager);
  assert.equal(result.exitCode, 1);
  assert.ok(result.output.includes("agent not found"));
});

test("MAH-010: handleAgentCli terminate idempotent", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });
  handleAgentCli(["terminate", agent.id], manager);

  const result = handleAgentCli(["terminate", agent.id], manager);
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.state, "terminated");
});

test("MAH-010: handleAgentCli logs subcommand", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });
  manager.appendLog(agent.id, "info", "custom_event", { foo: "bar" });

  const result = handleAgentCli(["logs", agent.id], manager);
  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes("spawn"));
  assert.ok(result.output.includes("custom_event"));
  assert.equal(result.data.length, 2);
});

test("MAH-010: handleAgentCli logs with --limit", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });
  for (let i = 0; i < 5; i++) {
    manager.appendLog(agent.id, "info", `event_${i}`);
  }

  const result = handleAgentCli(["logs", agent.id, "--limit", "3"], manager);
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.length, 3);
  assert.equal(result.data[0].event, "event_4");
});

test("MAH-010: handleAgentCli logs with --json", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const result = handleAgentCli(["logs", agent.id, "--json"], manager);
  assert.equal(result.exitCode, 0);
  const parsed = JSON.parse(result.output);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].event, "spawn");
});

test("MAH-010: handleAgentCli logs unknown agent", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["logs", "unknown"], manager);
  assert.equal(result.exitCode, 1);
  assert.ok(result.output.includes("agent not found"));
});

test("MAH-010: handleAgentCli logs invalid limit", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const result = handleAgentCli(["logs", agent.id, "--limit", "0"], manager);
  assert.equal(result.exitCode, 2);
  assert.ok(result.output.includes("--limit must be a positive integer"));

  const result2 = handleAgentCli(["logs", agent.id, "--limit", "abc"], manager);
  assert.equal(result2.exitCode, 2);
});

test("MAH-010: handleAgentCli help subcommand", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["help"], manager);
  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes("Usage: stridectl agent"));
  assert.ok(result.output.includes("list"));
  assert.ok(result.output.includes("spawn"));
  assert.ok(result.output.includes("pause"));
  assert.ok(result.output.includes("resume"));
  assert.ok(result.output.includes("terminate"));
  assert.ok(result.output.includes("logs"));
});

test("MAH-010: handleAgentCli unknown subcommand", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli(["unknown"], manager);
  assert.equal(result.exitCode, 2);
  assert.ok(result.output.includes("unknown subcommand"));
});

test("MAH-010: handleAgentCli no args shows help", () => {
  const manager = new AgentLifecycleManager();
  const result = handleAgentCli([], manager);
  assert.equal(result.exitCode, 0);
  assert.ok(result.output.includes("Usage: stridectl agent"));
});

test("MAH-010: listAgents returns deep copies (mutating result doesn't affect manager)", () => {
  const manager = new AgentLifecycleManager();
  manager.spawnAgent({ name: "Test", role: "coder" });

  const agents = manager.listAgents();
  agents[0].name = "Mutated";

  const fresh = manager.listAgents();
  assert.equal(fresh[0].name, "Test");
});

test("MAH-010: getAgent returns deep copy", () => {
  const manager = new AgentLifecycleManager();
  const agent = manager.spawnAgent({ name: "Test", role: "coder" });

  const found = manager.getAgent(agent.id);
  found.name = "Mutated";

  const fresh = manager.getAgent(agent.id);
  assert.equal(fresh.name, "Test");
});

test("MAH-010: clear removes all agents", () => {
  const manager = new AgentLifecycleManager();
  manager.spawnAgent({ name: "A", role: "r" });
  manager.spawnAgent({ name: "B", role: "r" });

  assert.equal(manager.listAgents().length, 2);
  manager.clear();
  assert.equal(manager.listAgents().length, 0);
});