/**
 * Multi-Agent Headless Architecture — Agent Registry & Capability Index (MAH-001).
 *
 * In-memory registry keyed by agentId storing agent metadata and capabilities.
 * Pure, additive module with zero breaking changes to existing files.
 */
import type { BackendId, HeadlessCapability } from "../adapters/contract.js";

export type AgentStatus = "idle" | "running" | "paused" | "terminated";

export interface AgentMetadata {
  /** Arbitrary key-value metadata for the agent (e.g., role, version, tags). */
  [key: string]: unknown;
}

export interface AgentRegistryEntry {
  /** Unique identifier for the agent. */
  agentId: string;
  /** Backend this agent is associated with. */
  backendId: BackendId;
  /** Capabilities this agent advertises. */
  capabilities: HeadlessCapability[];
  /** Current lifecycle status of the agent. */
  status: AgentStatus;
  /** Extensible metadata bag. */
  metadata: AgentMetadata;
  /** ISO timestamp when the agent was registered. */
  registeredAt: string;
}

/** Typed error for duplicate agent registration. */
export class DuplicateAgentError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`duplicate_agent:${agentId}`);
    this.name = "DuplicateAgentError";
    this.agentId = agentId;
  }
}

/** Typed error for invalid registration arguments. */
export class InvalidRegistrationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`invalid_registration:${field}:${message}`);
    this.name = "InvalidRegistrationError";
    this.field = field;
  }
}

/**
 * In-memory agent registry with capability-based lookup.
 * Thread-safe for single-threaded JS event loop; not designed for multi-process sharing.
 */
export class AgentRegistry {
  private readonly agents = new Map<string, AgentRegistryEntry>();

  /**
   * Register a new agent.
   * @throws {InvalidRegistrationError} if agentId or backendId is empty/invalid
   * @throws {DuplicateAgentError} if agentId already exists
   */
  registerAgent(entry: Omit<AgentRegistryEntry, "registeredAt">): AgentRegistryEntry {
    // Validate required fields
    if (!entry.agentId || typeof entry.agentId !== "string" || entry.agentId.trim() === "") {
      throw new InvalidRegistrationError("agentId", "must be a non-empty string");
    }
    if (!entry.backendId || typeof entry.backendId !== "string" || entry.backendId.trim() === "") {
      throw new InvalidRegistrationError("backendId", "must be a non-empty string");
    }
    if (!Array.isArray(entry.capabilities)) {
      throw new InvalidRegistrationError("capabilities", "must be an array");
    }
    if (!entry.status || !["idle", "running", "paused", "terminated"].includes(entry.status)) {
      throw new InvalidRegistrationError("status", "must be one of: idle, running, paused, terminated");
    }
    if (entry.metadata === null || typeof entry.metadata !== "object") {
      throw new InvalidRegistrationError("metadata", "must be an object");
    }

    // Check for duplicate
    if (this.agents.has(entry.agentId)) {
      throw new DuplicateAgentError(entry.agentId);
    }

    const now = new Date().toISOString();
    const fullEntry: AgentRegistryEntry = {
      ...entry,
      registeredAt: now,
    };

    this.agents.set(entry.agentId, fullEntry);
    return fullEntry;
  }

  /**
   * Unregister an agent by ID.
   * @returns true if agent was found and removed, false if not found
   */
  unregisterAgent(agentId: string): boolean {
    return this.agents.delete(agentId);
  }

  /**
   * Create a deep copy of an agent entry.
   */
  private cloneEntry(entry: AgentRegistryEntry): AgentRegistryEntry {
    return {
      ...entry,
      capabilities: [...entry.capabilities],
      metadata: { ...entry.metadata },
    };
  }

  /**
   * Find all agents that have the specified capability.
   * @returns Array of matching agents (deep copies, safe to mutate)
   */
  findAgents(capability: HeadlessCapability): AgentRegistryEntry[] {
    const results: AgentRegistryEntry[] = [];
    for (const entry of this.agents.values()) {
      if (entry.capabilities.includes(capability)) {
        results.push(this.cloneEntry(entry));
      }
    }
    return results;
  }

  /**
   * Get a single agent by ID.
   * @returns Deep copy of the agent entry, or undefined if not found
   */
  getAgent(agentId: string): AgentRegistryEntry | undefined {
    const entry = this.agents.get(agentId);
    return entry ? this.cloneEntry(entry) : undefined;
  }

  /**
   * List all registered agents.
   * @returns Array of all agents (deep copies, safe to mutate)
   */
  listAgents(): AgentRegistryEntry[] {
    const results: AgentRegistryEntry[] = [];
    for (const entry of this.agents.values()) {
      results.push(this.cloneEntry(entry));
    }
    return results;
  }

  /** Number of registered agents. */
  get size(): number {
    return this.agents.size;
  }

  /** Clear all agents (primarily for testing). */
  clear(): void {
    this.agents.clear();
  }
}
