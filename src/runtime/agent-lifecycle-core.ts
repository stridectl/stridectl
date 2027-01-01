/**
 * Pure agent-lifecycle algebra (STRIDECTL-LIFECYCLE-CORE-001).
 *
 * Lifecycle types and typed errors, spawn-spec validation, state-transition
 * guards, log/list decisions, registry-entry shaping and `stridectl agent`
 * CLI arg parsing/formatting over plain values. Zero host I/O: the adapter
 * owns the agent map, bus/registry ports, the clock and id generation.
 */

import type { AgentRegistryEntry } from "./registry.js";

/** Lifecycle state of a managed agent. */
export type AgentLifecycleState = "running" | "paused" | "terminated";

/** Log entry for agent lifecycle events. */
export interface AgentLogEntry {
  /** ISO timestamp of the log entry. */
  timestamp: string;
  /** Unique agent identifier. */
  agentId: string;
  /** Log severity level. */
  level: "info" | "warn" | "error";
  /** Event type (e.g., "spawn", "pause", "resume", "terminate", "custom"). */
  event: string;
  /** Optional structured detail payload. */
  detail?: Record<string, unknown>;
}

/** Managed agent with full lifecycle state and metadata. */
export interface ManagedAgent {
  /** Unique identifier for the agent. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Role designation (e.g., "planner", "coder", "reviewer"). */
  role: string;
  /** Current lifecycle state. */
  state: AgentLifecycleState;
  /** Array of capability strings. */
  capabilities: string[];
  /** ISO timestamp when the agent was created. */
  createdAt: string;
  /** ISO timestamp of last state change. */
  updatedAt: string;
  /** Optional extensible metadata. */
  metadata?: Record<string, unknown>;
}

/** Specification for spawning a new agent. */
export interface SpawnAgentSpec {
  /** Optional explicit ID; generated if not provided. */
  id?: string;
  /** Human-readable name (required). */
  name: string;
  /** Role designation (required). */
  role: string;
  /** Optional capabilities array. */
  capabilities?: string[];
  /** Optional extensible metadata. */
  metadata?: Record<string, unknown>;
}

/** Internal representation of a managed agent with logs. */
export interface InternalAgent extends ManagedAgent {
  logs: AgentLogEntry[];
}

/** Typed error for agent not found. */
export class AgentNotFoundError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`agent_not_found:${agentId}`);
    this.name = "AgentNotFoundError";
    this.agentId = agentId;
  }
}

/** Typed error for invalid state transition. */
export class InvalidStateTransitionError extends Error {
  readonly agentId: string;
  readonly fromState: AgentLifecycleState;
  readonly toState: AgentLifecycleState;

  constructor(agentId: string, fromState: AgentLifecycleState, toState: AgentLifecycleState) {
    super(`invalid_state_transition:${agentId}:${fromState}->${toState}`);
    this.name = "InvalidStateTransitionError";
    this.agentId = agentId;
    this.fromState = fromState;
    this.toState = toState;
  }
}

/** Typed error for invalid spawn specification. */
export class InvalidSpawnSpecError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`invalid_spawn_spec:${field}:${message}`);
    this.name = "InvalidSpawnSpecError";
    this.field = field;
  }
}

/**
 * Validate a spawn spec in historical field order: name, role, capabilities,
 * metadata. Throws InvalidSpawnSpecError on the first violation.
 */
export function validateSpawnSpec(spec: SpawnAgentSpec): void {
  if (!spec.name || typeof spec.name !== "string" || spec.name.trim() === "") {
    throw new InvalidSpawnSpecError("name", "must be a non-empty string");
  }
  if (!spec.role || typeof spec.role !== "string" || spec.role.trim() === "") {
    throw new InvalidSpawnSpecError("role", "must be a non-empty string");
  }
  if (spec.capabilities !== undefined && !Array.isArray(spec.capabilities)) {
    throw new InvalidSpawnSpecError("capabilities", "must be an array if provided");
  }
  if (spec.metadata !== undefined && (spec.metadata === null || typeof spec.metadata !== "object")) {
    throw new InvalidSpawnSpecError("metadata", "must be an object if provided");
  }
}

/**
 * Resolve the agent id for a spawn: explicit trimmed id, else the injected
 * generated id. Duplicate ids are an InvalidSpawnSpecError on field "id".
 */
export function resolveSpawnAgentId(spec: SpawnAgentSpec, existingIds: Iterable<string>, generatedId: string): string {
  const agentId = spec.id?.trim() || generatedId;
  if (new Set(existingIds).has(agentId)) {
    throw new InvalidSpawnSpecError("id", `agent with id "${agentId}" already exists`);
  }
  return agentId;
}

/** Build the internal agent record for a spawn (names/roles/capabilities trimmed). */
export function buildInternalAgent(args: {
  agentId: string;
  spec: SpawnAgentSpec;
  nowIso: string;
}): InternalAgent {
  const { agentId, spec, nowIso } = args;
  return {
    id: agentId,
    name: spec.name.trim(),
    role: spec.role.trim(),
    state: "running",
    capabilities: spec.capabilities?.map((c) => c.trim()).filter(Boolean) || [],
    createdAt: nowIso,
    updatedAt: nowIso,
    metadata: spec.metadata ? { ...spec.metadata } : undefined,
    logs: [],
  };
}

/** Strip logs, yielding the public ManagedAgent view. */
export function toManagedAgent(internal: InternalAgent): ManagedAgent {
  const { logs, ...managed } = internal;
  return managed;
}

/** Build a log entry (timestamp injected by the adapter's clock). */
export function buildLogEntry(args: {
  agentId: string;
  level: "info" | "warn" | "error";
  event: string;
  detail?: Record<string, unknown>;
  timestampIso: string;
}): AgentLogEntry {
  return {
    timestamp: args.timestampIso,
    agentId: args.agentId,
    level: args.level,
    event: args.event,
    detail: args.detail,
  };
}

/** Most-recent-first log view, optionally capped at a positive limit. */
export function recentLogs(logs: AgentLogEntry[], limit?: number): AgentLogEntry[] {
  const reversed = [...logs].reverse();
  if (limit !== undefined && limit > 0) {
    return reversed.slice(0, limit);
  }
  return reversed;
}

/** Filter agents by optional state and/or role (insertion order preserved). */
export function filterManagedAgents(
  agents: Iterable<InternalAgent>,
  filter?: { state?: AgentLifecycleState; role?: string }
): ManagedAgent[] {
  const results: ManagedAgent[] = [];
  for (const agent of agents) {
    if (filter?.state && agent.state !== filter.state) continue;
    if (filter?.role && agent.role !== filter.role) continue;
    results.push(toManagedAgent(agent));
  }
  return results;
}

/** Registry status string for a lifecycle state. */
export function registryStatusForState(state: AgentLifecycleState): AgentLifecycleState {
  return state === "running" ? "running" : state === "paused" ? "paused" : "terminated";
}

/** Registry entry registered on spawn. */
export function buildSpawnRegistryEntry(internal: InternalAgent): Omit<AgentRegistryEntry, "registeredAt"> {
  return {
    agentId: internal.id,
    backendId: "opencode" as const,
    capabilities: internal.capabilities as any,
    status: "running",
    metadata: { ...internal.metadata, name: internal.name, role: internal.role },
  };
}

/** Registry entry re-registered on a state transition. */
export function buildTransitionRegistryEntry(
  registryEntry: AgentRegistryEntry,
  agent: InternalAgent,
  newState: AgentLifecycleState
): Omit<AgentRegistryEntry, "registeredAt"> {
  return {
    ...registryEntry,
    status: registryStatusForState(newState),
    metadata: { ...registryEntry.metadata, ...agent.metadata },
  };
}

export type TransitionDecision =
  | { kind: "not_found" }
  | { kind: "invalid"; fromState: AgentLifecycleState; toState: AgentLifecycleState }
  | { kind: "idempotent" }
  | { kind: "apply"; fromState: AgentLifecycleState; toState: AgentLifecycleState };

/**
 * Guarded-transition decision, encoding the historical rules exactly:
 * terminated agents reject every non-terminated target; re-terminating a
 * terminated agent is idempotent; a same-state non-terminated transition
 * still applies (timestamp/log/event side effects in the adapter).
 * When `requiredFrom` is given, the current state must equal it first.
 */
export function evaluateTransition(args: {
  currentState: AgentLifecycleState | undefined;
  toState: AgentLifecycleState;
  requiredFrom?: AgentLifecycleState;
}): TransitionDecision {
  const { currentState, toState, requiredFrom } = args;
  if (currentState === undefined) return { kind: "not_found" };
  if (requiredFrom !== undefined && currentState !== requiredFrom) {
    return { kind: "invalid", fromState: currentState, toState };
  }
  if (currentState === "terminated" && toState !== "terminated") {
    return { kind: "invalid", fromState: currentState, toState };
  }
  if (currentState === toState && toState === "terminated") {
    return { kind: "idempotent" };
  }
  return { kind: "apply", fromState: currentState, toState };
}

/** CLI result envelope used by the agent subcommand handler. */
export interface AgentCliResult {
  exitCode: number;
  output: string;
  data?: unknown;
}

export const AGENT_CLI_HELP = `Usage: stridectl agent <subcommand> [options]

Subcommands:
  list [--state <state>] [--role <role>] [--json]    List agents
  spawn --name <name> --role <role> [--id <id>] [--cap <cap>...]  Spawn a new agent
  pause <agentId>                                   Pause a running agent
  resume <agentId>                                  Resume a paused agent
  terminate <agentId>                               Terminate an agent
  logs <agentId> [--limit <n>] [--json]             Get agent logs
  help                                              Show this help

State values: running, paused, terminated
Log levels: info, warn, error`;

export function isAgentCliHelpRequest(subcommand: string | undefined): boolean {
  return !subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h";
}

export type ListArgsParse =
  | { ok: true; filter: { state?: AgentLifecycleState; role?: string }; jsonOutput: boolean }
  | { ok: false; result: AgentCliResult };

export function parseListArgs(subArgs: string[]): ListArgsParse {
  const filter: { state?: AgentLifecycleState; role?: string } = {};
  let jsonOutput = false;
  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (arg === "--state" && i + 1 < subArgs.length) {
      const state = subArgs[++i];
      if (!["running", "paused", "terminated"].includes(state)) {
        return { ok: false, result: { exitCode: 2, output: `Error: invalid state "${state}". Must be one of: running, paused, terminated` } };
      }
      filter.state = state as AgentLifecycleState;
    } else if (arg === "--role" && i + 1 < subArgs.length) {
      filter.role = subArgs[++i];
    } else if (arg === "--json") {
      jsonOutput = true;
    } else {
      return { ok: false, result: { exitCode: 2, output: `Error: unknown option "${arg}" for list` } };
    }
  }
  return { ok: true, filter, jsonOutput };
}

export type SpawnArgsParse =
  | { ok: true; spec: SpawnAgentSpec }
  | { ok: false; result: AgentCliResult };

export function parseSpawnArgs(subArgs: string[]): SpawnArgsParse {
  const spec: SpawnAgentSpec = { name: "", role: "", capabilities: [] };
  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (arg === "--name" && i + 1 < subArgs.length) {
      spec.name = subArgs[++i];
    } else if (arg === "--role" && i + 1 < subArgs.length) {
      spec.role = subArgs[++i];
    } else if (arg === "--id" && i + 1 < subArgs.length) {
      spec.id = subArgs[++i];
    } else if (arg === "--cap" && i + 1 < subArgs.length) {
      spec.capabilities!.push(subArgs[++i]);
    } else {
      return { ok: false, result: { exitCode: 2, output: `Error: unknown option "${arg}" for spawn` } };
    }
  }
  if (!spec.name) {
    return { ok: false, result: { exitCode: 2, output: "Error: --name is required for spawn" } };
  }
  if (!spec.role) {
    return { ok: false, result: { exitCode: 2, output: "Error: --role is required for spawn" } };
  }
  return { ok: true, spec };
}

export type LogsArgsParse =
  | { ok: true; agentId: string; limit?: number; jsonOutput: boolean }
  | { ok: false; result: AgentCliResult };

export function parseLogsArgs(subArgs: string[]): LogsArgsParse {
  if (subArgs.length < 1) {
    return { ok: false, result: { exitCode: 2, output: "Usage: stridectl agent logs <agentId> [--limit <n>] [--json]" } };
  }
  const agentId = subArgs[0];
  let limit: number | undefined;
  let jsonOutput = false;
  for (let i = 1; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (arg === "--limit" && i + 1 < subArgs.length) {
      const lim = parseInt(subArgs[++i], 10);
      if (isNaN(lim) || lim < 1) {
        return { ok: false, result: { exitCode: 2, output: "Error: --limit must be a positive integer" } };
      }
      limit = lim;
    } else if (arg === "--json") {
      jsonOutput = true;
    } else {
      return { ok: false, result: { exitCode: 2, output: `Error: unknown option "${arg}" for logs` } };
    }
  }
  return { ok: true, agentId, limit, jsonOutput };
}

export function formatAgentListLine(agent: ManagedAgent): string {
  return `${agent.id}  ${agent.name}  ${agent.role}  ${agent.state}  ${agent.capabilities.join(",") || "-"}`;
}

export function formatAgentLogLine(entry: AgentLogEntry): string {
  return `[${entry.timestamp}] ${entry.level.toUpperCase()} ${entry.event}${entry.detail ? ` ${JSON.stringify(entry.detail)}` : ""}`;
}

export function formatAgentListOutput(agents: ManagedAgent[], jsonOutput: boolean): AgentCliResult {
  if (jsonOutput) {
    return { exitCode: 0, output: JSON.stringify(agents, null, 2), data: agents };
  }
  if (agents.length === 0) {
    return { exitCode: 0, output: "No agents found.", data: agents };
  }
  return { exitCode: 0, output: agents.map(formatAgentListLine).join("\n"), data: agents };
}

export function formatAgentLogsOutput(logs: AgentLogEntry[], jsonOutput: boolean): AgentCliResult {
  if (jsonOutput) {
    return { exitCode: 0, output: JSON.stringify(logs, null, 2), data: logs };
  }
  if (logs.length === 0) {
    return { exitCode: 0, output: "No logs found.", data: logs };
  }
  return { exitCode: 0, output: logs.map(formatAgentLogLine).join("\n"), data: logs };
}

export function formatSpawnedAgent(agent: ManagedAgent): AgentCliResult {
  return {
    exitCode: 0,
    output: `Spawned agent: ${agent.id} (${agent.name}, ${agent.role}, ${agent.state})`,
    data: agent,
  };
}

export function formatLifecycleAgent(verb: string, agent: ManagedAgent): AgentCliResult {
  return {
    exitCode: 0,
    output: `${verb} agent: ${agent.id} (${agent.name}, ${agent.state})`,
    data: agent,
  };
}

/** Classify a thrown manager error into the CLI result envelope. */
export function classifyAgentCliError(err: unknown): AgentCliResult {
  if (err instanceof AgentNotFoundError) {
    return { exitCode: 1, output: `Error: agent not found: ${err.agentId}` };
  }
  if (err instanceof InvalidStateTransitionError) {
    return { exitCode: 1, output: `Error: invalid state transition for agent ${err.agentId}: ${err.fromState} -> ${err.toState}` };
  }
  if (err instanceof InvalidSpawnSpecError) {
    return { exitCode: 2, output: `Error: invalid spawn spec (${err.field}): ${err.message}` };
  }
  return { exitCode: 1, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
}
