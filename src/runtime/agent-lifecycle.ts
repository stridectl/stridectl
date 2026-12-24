/**
 * Multi-Agent Headless Architecture — Agent Lifecycle CLI & API (MAH-010).
 *
 * Provides agent lifecycle management (spawn, pause, resume, terminate, logs)
 * with an optional EventBus for lifecycle events and AgentRegistry for persistence.
 * Includes a CLI command handler for `stridectl agent` subcommands.
 *
 * STRIDECTL-LIFECYCLE-CORE-001: types, errors, validation, transition guards,
 * log/list decisions, registry-entry shaping and CLI parsing/formatting live
 * in `agent-lifecycle-core.ts`; this module owns the agent map, bus/registry
 * ports, the clock and id generation.
 */

import { EventBus } from "./bus.js";
import { AgentRegistry, AgentRegistryEntry } from "./registry.js";
import {
  AGENT_CLI_HELP,
  AgentNotFoundError,
  buildInternalAgent,
  buildLogEntry,
  buildSpawnRegistryEntry,
  buildTransitionRegistryEntry,
  classifyAgentCliError,
  evaluateTransition,
  filterManagedAgents,
  formatAgentListOutput,
  formatAgentLogsOutput,
  formatLifecycleAgent,
  formatSpawnedAgent,
  InvalidSpawnSpecError,
  InvalidStateTransitionError,
  isAgentCliHelpRequest,
  parseListArgs,
  parseLogsArgs,
  parseSpawnArgs,
  recentLogs,
  resolveSpawnAgentId,
  toManagedAgent,
  validateSpawnSpec,
  type AgentLifecycleState,
  type AgentLogEntry,
  type InternalAgent,
  type ManagedAgent,
  type SpawnAgentSpec,
} from "./agent-lifecycle-core.js";

export {
  AgentNotFoundError,
  InvalidSpawnSpecError,
  InvalidStateTransitionError,
} from "./agent-lifecycle-core.js";
export type {
  AgentLifecycleState,
  AgentLogEntry,
  ManagedAgent,
  SpawnAgentSpec,
} from "./agent-lifecycle-core.js";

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
    const entry = buildLogEntry({
      agentId,
      level,
      event,
      detail,
      timestampIso: new Date().toISOString(),
    });
    agent.logs.push(entry);
    return entry;
  }

  /**
   * Update agent state and timestamp, emit event, and log.
   */
  private transitionState(agentId: string, newState: AgentLifecycleState, event: string): ManagedAgent {
    const agent = this.agents.get(agentId);
    const decision = evaluateTransition({ currentState: agent?.state, toState: newState });
    if (decision.kind === "not_found" || !agent) {
      throw new AgentNotFoundError(agentId);
    }
    if (decision.kind === "invalid") {
      throw new InvalidStateTransitionError(agentId, decision.fromState, decision.toState);
    }
    if (decision.kind === "idempotent") {
      return toManagedAgent(agent);
    }
    const oldState = decision.fromState;
    agent.state = newState;
    agent.updatedAt = new Date().toISOString();
    this.appendLogInternal(agentId, "info", event, { fromState: oldState, toState: newState });
    this.emitLifecycleEvent(event, toManagedAgent(agent), { fromState: oldState, toState: newState });

    // Sync with registry if attached
    if (this.registry) {
      const registryEntry = this.registry.getAgent(agentId);
      if (registryEntry) {
        // Update registry entry status - unregister and re-register with new status
        this.registry.unregisterAgent(agentId);
        this.registry.registerAgent(buildTransitionRegistryEntry(registryEntry, agent, newState));
      }
    }

    return toManagedAgent(agent);
  }

  /**
   * Spawn a new agent.
   * @param spec - Agent specification.
   * @returns The created ManagedAgent (starts in 'running' state).
   * @throws {InvalidSpawnSpecError} if spec is invalid.
   */
  spawnAgent(spec: SpawnAgentSpec): ManagedAgent {
    validateSpawnSpec(spec);

    const agentId = resolveSpawnAgentId(spec, this.agents.keys(), this.generateAgentId());

    const now = new Date().toISOString();
    const internalAgent = buildInternalAgent({ agentId, spec, nowIso: now });

    this.agents.set(agentId, internalAgent);
    this.appendLogInternal(agentId, "info", "spawn", { name: internalAgent.name, role: internalAgent.role });
    this.emitLifecycleEvent("spawn", toManagedAgent(internalAgent));

    // Register in registry if attached
    if (this.registry) {
      this.registry.registerAgent(buildSpawnRegistryEntry(internalAgent));
    }

    return toManagedAgent(internalAgent);
  }

  /**
   * List agents with optional filtering.
   * @param filter - Optional filter by state and/or role.
   * @returns Array of ManagedAgent (deep copies, safe to mutate).
   */
  listAgents(filter?: { state?: AgentLifecycleState; role?: string }): ManagedAgent[] {
    return filterManagedAgents(this.agents.values(), filter);
  }

  /**
   * Get a single agent by ID.
   * @param agentId - The agent ID.
   * @returns ManagedAgent or undefined if not found.
   */
  getAgent(agentId: string): ManagedAgent | undefined {
    const agent = this.agents.get(agentId);
    return agent ? toManagedAgent(agent) : undefined;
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
    const decision = evaluateTransition({ currentState: agent?.state, toState: "paused", requiredFrom: "running" });
    if (decision.kind === "not_found") {
      throw new AgentNotFoundError(agentId);
    }
    if (decision.kind === "invalid") {
      throw new InvalidStateTransitionError(agentId, decision.fromState, decision.toState);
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
    const decision = evaluateTransition({ currentState: agent?.state, toState: "running", requiredFrom: "paused" });
    if (decision.kind === "not_found") {
      throw new AgentNotFoundError(agentId);
    }
    if (decision.kind === "invalid") {
      throw new InvalidStateTransitionError(agentId, decision.fromState, decision.toState);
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
    const decision = evaluateTransition({ currentState: agent?.state, toState: "terminated" });
    if (decision.kind === "not_found" || !agent) {
      throw new AgentNotFoundError(agentId);
    }
    if (decision.kind === "idempotent") {
      // Idempotent: return current state
      return toManagedAgent(agent);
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
    return recentLogs(agent.logs, limit);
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

  if (isAgentCliHelpRequest(subcommand)) {
    return {
      exitCode: 0,
      output: AGENT_CLI_HELP,
      data: null,
    };
  }

  try {
    switch (subcommand) {
      case "list": {
        const parsed = parseListArgs(subArgs);
        if (!parsed.ok) return parsed.result;
        const agents = manager.listAgents(parsed.filter);
        return formatAgentListOutput(agents, parsed.jsonOutput);
      }

      case "spawn": {
        const parsed = parseSpawnArgs(subArgs);
        if (!parsed.ok) return parsed.result;
        const agent = manager.spawnAgent(parsed.spec);
        return formatSpawnedAgent(agent);
      }

      case "pause": {
        if (subArgs.length !== 1) {
          return { exitCode: 2, output: "Usage: stridectl agent pause <agentId>" };
        }
        const agent = manager.pauseAgent(subArgs[0]);
        return formatLifecycleAgent("Paused", agent);
      }

      case "resume": {
        if (subArgs.length !== 1) {
          return { exitCode: 2, output: "Usage: stridectl agent resume <agentId>" };
        }
        const agent = manager.resumeAgent(subArgs[0]);
        return formatLifecycleAgent("Resumed", agent);
      }

      case "terminate": {
        if (subArgs.length !== 1) {
          return { exitCode: 2, output: "Usage: stridectl agent terminate <agentId>" };
        }
        const agent = manager.terminateAgent(subArgs[0]);
        return formatLifecycleAgent("Terminated", agent);
      }

      case "logs": {
        const parsed = parseLogsArgs(subArgs);
        if (!parsed.ok) return parsed.result;
        const logs = manager.getAgentLogs(parsed.agentId, parsed.limit);
        return formatAgentLogsOutput(logs, parsed.jsonOutput);
      }

      default:
        return { exitCode: 2, output: `Error: unknown subcommand "${subcommand}". Run 'stridectl agent help' for usage.` };
    }
  } catch (err) {
    return classifyAgentCliError(err);
  }
}
