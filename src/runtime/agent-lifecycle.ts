/**
 * Multi-Agent Headless Architecture — Agent Lifecycle CLI & API (MAH-010).
 *
 * Provides agent lifecycle management (spawn, pause, resume, terminate, logs)
 * with an optional EventBus for lifecycle events and AgentRegistry for persistence.
 * Includes a CLI command handler for `stridectl agent` subcommands.
 */

import { EventBus } from "./bus.js";
import { AgentRegistry, AgentRegistryEntry } from "./registry.js";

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
interface InternalAgent extends ManagedAgent {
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
 * Manages agent lifecycle: spawn, pause, resume, terminate, and log retrieval.
 * Can optionally integrate with an EventBus for lifecycle events and AgentRegistry for persistence.
 */
export class AgentLifecycleManager {
  private readonly agents = new Map<string, InternalAgent>();
  private readonly bus?: EventBus;
  private readonly registry?: AgentRegistry;

  /**
   * Create a new AgentLifecycleManager.
   * @param options - Optional EventBus for lifecycle events and AgentRegistry for persistence.
   */
  constructor(options?: { bus?: EventBus; registry?: AgentRegistry }) {
    this.bus = options?.bus;
    this.registry = options?.registry;
  }

  /**
   * Generate a unique agent ID.
   */
  private generateAgentId(): string {
    return `agent_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }

  /**
   * Emit a lifecycle event to the bus if attached.
   */
  private emitLifecycleEvent(event: string, agent: ManagedAgent, detail?: Record<string, unknown>): void {
    if (this.bus) {
      this.bus.publish(`agent.lifecycle.${event}`, { agent, ...detail });
    }
  }

  /**
   * Append a log entry to an agent's log.
   */
  private appendLogInternal(agentId: string, level: "info" | "warn" | "error", event: string, detail?: Record<string, unknown>): AgentLogEntry {
    const agent = this.agents.get(agentId);
    if (!agent) {
      throw new AgentNotFoundError(agentId);
    }
    const entry: AgentLogEntry = {
      timestamp: new Date().toISOString(),
      agentId,
      level,
      event,
      detail,
    };
    agent.logs.push(entry);
    return entry;
  }

  /**
   * Update agent state and timestamp, emit event, and log.
   */
  private transitionState(agentId: string, newState: AgentLifecycleState, event: string): ManagedAgent {
    const agent = this.agents.get(agentId);
    if (!agent) {
      throw new AgentNotFoundError(agentId);
    }
    if (agent.state === "terminated" && newState !== "terminated") {
      throw new InvalidStateTransitionError(agentId, agent.state, newState);
    }
    const oldState = agent.state;
    if (oldState === newState) {
      // Idempotent for terminate; for others, could be considered no-op
      if (newState === "terminated") {
        return this.toManagedAgent(agent);
      }
    }
    agent.state = newState;
    agent.updatedAt = new Date().toISOString();
    this.appendLogInternal(agentId, "info", event, { fromState: oldState, toState: newState });
    this.emitLifecycleEvent(event, this.toManagedAgent(agent), { fromState: oldState, toState: newState });

    // Sync with registry if attached
    if (this.registry) {
      const registryEntry = this.registry.getAgent(agentId);
      if (registryEntry) {
        // Update registry entry status - unregister and re-register with new status
        this.registry.unregisterAgent(agentId);
        this.registry.registerAgent({
          ...registryEntry,
          status: newState === "running" ? "running" : newState === "paused" ? "paused" : "terminated",
          metadata: { ...registryEntry.metadata, ...agent.metadata },
        });
      }
    }

    return this.toManagedAgent(agent);
  }

  /**
   * Convert internal agent to public ManagedAgent (without logs).
   */
  private toManagedAgent(internal: InternalAgent): ManagedAgent {
    const { logs, ...managed } = internal;
    return managed;
  }

  /**
   * Spawn a new agent.
   * @param spec - Agent specification.
   * @returns The created ManagedAgent (starts in 'running' state).
   * @throws {InvalidSpawnSpecError} if spec is invalid.
   */
  spawnAgent(spec: SpawnAgentSpec): ManagedAgent {
    // Validate spec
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

    const agentId = spec.id?.trim() || this.generateAgentId();
    if (this.agents.has(agentId)) {
      throw new InvalidSpawnSpecError("id", `agent with id "${agentId}" already exists`);
    }

    const now = new Date().toISOString();
    const internalAgent: InternalAgent = {
      id: agentId,
      name: spec.name.trim(),
      role: spec.role.trim(),
      state: "running",
      capabilities: spec.capabilities?.map((c) => c.trim()).filter(Boolean) || [],
      createdAt: now,
      updatedAt: now,
      metadata: spec.metadata ? { ...spec.metadata } : undefined,
      logs: [],
    };

    this.agents.set(agentId, internalAgent);
    this.appendLogInternal(agentId, "info", "spawn", { name: internalAgent.name, role: internalAgent.role });
    this.emitLifecycleEvent("spawn", this.toManagedAgent(internalAgent));

    // Register in registry if attached
    if (this.registry) {
      this.registry.registerAgent({
        agentId,
        backendId: "opencode",
        capabilities: internalAgent.capabilities as any,
        status: "running",
        metadata: { ...internalAgent.metadata, name: internalAgent.name, role: internalAgent.role },
      });
    }

    return this.toManagedAgent(internalAgent);
  }

  /**
   * List agents with optional filtering.
   * @param filter - Optional filter by state and/or role.
   * @returns Array of ManagedAgent (deep copies, safe to mutate).
   */
  listAgents(filter?: { state?: AgentLifecycleState; role?: string }): ManagedAgent[] {
    const results: ManagedAgent[] = [];
    for (const agent of this.agents.values()) {
      if (filter?.state && agent.state !== filter.state) continue;
      if (filter?.role && agent.role !== filter.role) continue;
      results.push(this.toManagedAgent(agent));
    }
    return results;
  }

  /**
   * Get a single agent by ID.
   * @param agentId - The agent ID.
   * @returns ManagedAgent or undefined if not found.
   */
  getAgent(agentId: string): ManagedAgent | undefined {
    const agent = this.agents.get(agentId);
    return agent ? this.toManagedAgent(agent) : undefined;
  }

  /**
   * Pause a running agent.
   * @param agentId - The agent ID.
   * @returns The updated ManagedAgent.
   * @throws {AgentNotFoundError} if agent not found.
   * @throws {InvalidStateTransitionError} if agent is not in 'running' state.
   */
  pauseAgent(agentId: string): ManagedAgent {
    const agent = this.agents.get(agentId);
    if (!agent) {
      throw new AgentNotFoundError(agentId);
    }
    if (agent.state !== "running") {
      throw new InvalidStateTransitionError(agentId, agent.state, "paused");
    }
    return this.transitionState(agentId, "paused", "pause");
  }

  /**
   * Resume a paused agent.
   * @param agentId - The agent ID.
   * @returns The updated ManagedAgent.
   * @throws {AgentNotFoundError} if agent not found.
   * @throws {InvalidStateTransitionError} if agent is not in 'paused' state.
   */
  resumeAgent(agentId: string): ManagedAgent {
    const agent = this.agents.get(agentId);
    if (!agent) {
      throw new AgentNotFoundError(agentId);
    }
    if (agent.state !== "paused") {
      throw new InvalidStateTransitionError(agentId, agent.state, "running");
    }
    return this.transitionState(agentId, "running", "resume");
  }

  /**
   * Terminate an agent (running or paused).
   * Idempotent: terminating an already terminated agent returns the agent.
   * @param agentId - The agent ID.
   * @returns The updated ManagedAgent (in 'terminated' state).
   * @throws {AgentNotFoundError} if agent not found.
   */
  terminateAgent(agentId: string): ManagedAgent {
    const agent = this.agents.get(agentId);
    if (!agent) {
      throw new AgentNotFoundError(agentId);
    }
    if (agent.state === "terminated") {
      // Idempotent: return current state
      return this.toManagedAgent(agent);
    }
    return this.transitionState(agentId, "terminated", "terminate");
  }

  /**
   * Append a log entry for an agent.
   * @param agentId - The agent ID.
   * @param level - Log level.
   * @param event - Event type.
   * @param detail - Optional structured detail.
   * @returns The created AgentLogEntry.
   * @throws {AgentNotFoundError} if agent not found.
   */
  appendLog(agentId: string, level: "info" | "warn" | "error", event: string, detail?: Record<string, unknown>): AgentLogEntry {
    return this.appendLogInternal(agentId, level, event, detail);
  }

  /**
   * Get log entries for an agent.
   * @param agentId - The agent ID.
   * @param limit - Optional maximum number of entries to return (most recent first).
   * @returns Array of AgentLogEntry (most recent first).
   * @throws {AgentNotFoundError} if agent not found.
   */
  getAgentLogs(agentId: string, limit?: number): AgentLogEntry[] {
    const agent = this.agents.get(agentId);
    if (!agent) {
      throw new AgentNotFoundError(agentId);
    }
    const logs = [...agent.logs].reverse(); // Most recent first
    if (limit !== undefined && limit > 0) {
      return logs.slice(0, limit);
    }
    return logs;
  }

  /**
   * Get the internal agent map (for testing/inspection).
   * @returns Readonly map of agentId to InternalAgent.
   */
  getInternalAgents(): ReadonlyMap<string, InternalAgent> {
    return this.agents;
  }

  /**
   * Clear all agents (primarily for testing).
   */
  clear(): void {
    this.agents.clear();
  }
}

/**
 * CLI command handler for `stridectl agent` subcommands.
 * @param args - Command line arguments (process.argv.slice(2) style).
 * @param manager - AgentLifecycleManager instance.
 * @returns Result object with exitCode, output, and optional data.
 */
export function handleAgentCli(
  args: string[],
  manager: AgentLifecycleManager
): { exitCode: number; output: string; data?: unknown } {
  const [subcommand, ...subArgs] = args;

  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    return {
      exitCode: 0,
      output: `Usage: stridectl agent <subcommand> [options]

Subcommands:
  list [--state <state>] [--role <role>] [--json]    List agents
  spawn --name <name> --role <role> [--id <id>] [--cap <cap>...]  Spawn a new agent
  pause <agentId>                                   Pause a running agent
  resume <agentId>                                  Resume a paused agent
  terminate <agentId>                               Terminate an agent
  logs <agentId> [--limit <n>] [--json]             Get agent logs
  help                                              Show this help

State values: running, paused, terminated
Log levels: info, warn, error`,
      data: null,
    };
  }

  try {
    switch (subcommand) {
      case "list": {
        const filter: { state?: AgentLifecycleState; role?: string } = {};
        let jsonOutput = false;
        for (let i = 0; i < subArgs.length; i++) {
          const arg = subArgs[i];
          if (arg === "--state" && i + 1 < subArgs.length) {
            const state = subArgs[++i];
            if (!["running", "paused", "terminated"].includes(state)) {
              return { exitCode: 2, output: `Error: invalid state "${state}". Must be one of: running, paused, terminated` };
            }
            filter.state = state as AgentLifecycleState;
          } else if (arg === "--role" && i + 1 < subArgs.length) {
            filter.role = subArgs[++i];
          } else if (arg === "--json") {
            jsonOutput = true;
          } else {
            return { exitCode: 2, output: `Error: unknown option "${arg}" for list` };
          }
        }
        const agents = manager.listAgents(filter);
        if (jsonOutput) {
          return { exitCode: 0, output: JSON.stringify(agents, null, 2), data: agents };
        }
        if (agents.length === 0) {
          return { exitCode: 0, output: "No agents found.", data: agents };
        }
        const lines = agents.map(
          (a) => `${a.id}  ${a.name}  ${a.role}  ${a.state}  ${a.capabilities.join(",") || "-"}`,
        );
        return { exitCode: 0, output: lines.join("\n"), data: agents };
      }

      case "spawn": {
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
            return { exitCode: 2, output: `Error: unknown option "${arg}" for spawn` };
          }
        }
        if (!spec.name) {
          return { exitCode: 2, output: "Error: --name is required for spawn" };
        }
        if (!spec.role) {
          return { exitCode: 2, output: "Error: --role is required for spawn" };
        }
        const agent = manager.spawnAgent(spec);
        return {
          exitCode: 0,
          output: `Spawned agent: ${agent.id} (${agent.name}, ${agent.role}, ${agent.state})`,
          data: agent,
        };
      }

      case "pause": {
        if (subArgs.length !== 1) {
          return { exitCode: 2, output: "Usage: stridectl agent pause <agentId>" };
        }
        const agent = manager.pauseAgent(subArgs[0]);
        return {
          exitCode: 0,
          output: `Paused agent: ${agent.id} (${agent.name}, ${agent.state})`,
          data: agent,
        };
      }

      case "resume": {
        if (subArgs.length !== 1) {
          return { exitCode: 2, output: "Usage: stridectl agent resume <agentId>" };
        }
        const agent = manager.resumeAgent(subArgs[0]);
        return {
          exitCode: 0,
          output: `Resumed agent: ${agent.id} (${agent.name}, ${agent.state})`,
          data: agent,
        };
      }

      case "terminate": {
        if (subArgs.length !== 1) {
          return { exitCode: 2, output: "Usage: stridectl agent terminate <agentId>" };
        }
        const agent = manager.terminateAgent(subArgs[0]);
        return {
          exitCode: 0,
          output: `Terminated agent: ${agent.id} (${agent.name}, ${agent.state})`,
          data: agent,
        };
      }

      case "logs": {
        if (subArgs.length < 1) {
          return { exitCode: 2, output: "Usage: stridectl agent logs <agentId> [--limit <n>] [--json]" };
        }
        const agentId = subArgs[0];
        let limit: number | undefined;
        let jsonOutput = false;
        for (let i = 1; i < subArgs.length; i++) {
          const arg = subArgs[i];
          if (arg === "--limit" && i + 1 < subArgs.length) {
            const lim = parseInt(subArgs[++i], 10);
            if (isNaN(lim) || lim < 1) {
              return { exitCode: 2, output: "Error: --limit must be a positive integer" };
            }
            limit = lim;
          } else if (arg === "--json") {
            jsonOutput = true;
          } else {
            return { exitCode: 2, output: `Error: unknown option "${arg}" for logs` };
          }
        }
        const logs = manager.getAgentLogs(agentId, limit);
        if (jsonOutput) {
          return { exitCode: 0, output: JSON.stringify(logs, null, 2), data: logs };
        }
        if (logs.length === 0) {
          return { exitCode: 0, output: "No logs found.", data: logs };
        }
        const lines = logs.map(
          (l) => `[${l.timestamp}] ${l.level.toUpperCase()} ${l.event}${l.detail ? ` ${JSON.stringify(l.detail)}` : ""}`,
        );
        return { exitCode: 0, output: lines.join("\n"), data: logs };
      }

      default:
        return { exitCode: 2, output: `Error: unknown subcommand "${subcommand}". Run 'stridectl agent help' for usage.` };
    }
  } catch (err) {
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
}