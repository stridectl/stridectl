/**
 * Multi-Agent Headless Architecture — Fleet Supervisor (MAH-005).
 *
 * Coordinates multiple executor pools to execute TaskGraph DAGs.
 * Composes AgentRegistry, EventBus, and a pluggable executor pool map.
 * Pure, additive module with zero breaking changes to existing files.
 */
import { AgentRegistry } from "./registry.js";
import { EventBus } from "./bus.js";
import type { TaskGraph, TaskNode } from "./planner.js";
import { validateTaskGraph } from "./planner.js";

export interface ExecutorPool {
  poolId: string;
  capabilities: string[];
  executor: {
    run: (node: TaskNode) => Promise<unknown>;
  };
}

export interface FleetHealth {
  pools: number;
  activeCount: number;
  totalCompleted: number;
  totalFailed: number;
  shutdown: boolean;
}

interface PoolState {
  pool: ExecutorPool;
  activeTasks: number;
}

interface ScheduledTask {
  node: TaskNode;
  poolId: string;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/**
 * FleetSupervisor coordinates multiple executor pools to execute TaskGraph DAGs.
 * It manages pool registration, task scheduling with dependency resolution,
 * parallel execution of independent nodes, and fleet-wide health monitoring.
 */
export class FleetSupervisor {
  private readonly registry: AgentRegistry;
  private readonly bus: EventBus;
  private readonly pools = new Map<string, PoolState>();
  private activeCount = 0;
  private totalCompleted = 0;
  private totalFailed = 0;
  private shutdown = false;
  private readonly pendingSchedules = new Set<Promise<Map<string, unknown>>>();

  /**
   * Create a new FleetSupervisor.
   * @param registry - Optional AgentRegistry instance (creates new if not provided)
   * @param bus - Optional EventBus instance (creates new if not provided)
   */
  constructor(registry?: AgentRegistry, bus?: EventBus) {
    this.registry = registry ?? new AgentRegistry();
    this.bus = bus ?? new EventBus();
  }

  /**
   * Register an executor pool with the fleet.
   * @param poolId - Unique identifier for the pool
   * @param capabilities - Array of capability strings this pool provides
   * @param executor - Object with a run method that executes a TaskNode
   * @throws Error if poolId already registered or shutdown has been called
   */
  registerPool(poolId: string, capabilities: string[], executor: { run: (node: TaskNode) => Promise<unknown> }): void {
    if (this.shutdown) {
      throw new Error("cannot register pool: fleet is shutdown");
    }
    if (this.pools.has(poolId)) {
      throw new Error(`pool already registered: ${poolId}`);
    }
    if (!poolId || typeof poolId !== "string" || poolId.trim() === "") {
      throw new Error("poolId must be a non-empty string");
    }
    if (!Array.isArray(capabilities)) {
      throw new Error("capabilities must be an array");
    }
    if (!executor || typeof executor.run !== "function") {
      throw new Error("executor must have a run function");
    }

    this.pools.set(poolId, {
      pool: { poolId, capabilities, executor },
      activeTasks: 0,
    });
  }

  /**
   * Schedule and execute a TaskGraph.
   * Validates the graph, executes nodes respecting DAG dependency order,
   * dispatches independent ready nodes in parallel across available pools.
   * @param graph - TaskGraph to execute
   * @returns Promise resolving to Map of nodeId -> result
   * @throws Error if graph is invalid or fleet is shutdown
   */
  async schedule(graph: TaskGraph): Promise<Map<string, unknown>> {
    if (this.shutdown) {
      throw new Error("cannot schedule: fleet is shutdown");
    }

    // Validate the task graph
    const validation = validateTaskGraph(graph);
    if (!validation.valid) {
      throw new Error(`invalid task graph: ${validation.errors.join("; ")}`);
    }

    const results = new Map<string, unknown>();
    const completedNodes = new Set<string>();
    const inProgress = new Map<string, ScheduledTask>();
    const nodeMap = new Map<string, TaskNode>();

    for (const node of graph.nodes) {
      nodeMap.set(node.id, node);
    }

    // Build adjacency list and in-degree counts
    const adj = new Map<string, string[]>();
    const inDegree = new Map<string, number>();

    for (const node of graph.nodes) {
      adj.set(node.id, []);
      inDegree.set(node.id, 0);
    }

    for (const edge of graph.edges) {
      const fromList = adj.get(edge.from);
      if (fromList) {
        fromList.push(edge.to);
      }
      inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    }

    // Find initial ready nodes (in-degree 0)
    const readyQueue: TaskNode[] = [];
    for (const [nodeId, degree] of inDegree.entries()) {
      if (degree === 0) {
        readyQueue.push(nodeMap.get(nodeId)!);
      }
    }

    // Track if we have any pending work
    let hasPendingWork = readyQueue.length > 0 || inProgress.size > 0;

    const schedulePromise = new Promise<Map<string, unknown>>((resolve, reject) => {
      const processQueue = async () => {
        while (hasPendingWork && !this.shutdown) {
          // Dispatch ready nodes to available pools
          while (readyQueue.length > 0) {
            const node = readyQueue.shift()!;
            const pool = this.selectPool(node);
            if (!pool) {
              // No pool available with required capabilities - put back and wait
              readyQueue.unshift(node);
              break;
            }

            this.activeCount++;
            pool.activeTasks++;

            const taskPromise = this.executeNode(node, pool.pool.poolId);
            const scheduledTask: ScheduledTask = {
              node,
              poolId: pool.pool.poolId,
              promise: taskPromise,
              resolve: () => {},
              reject: () => {},
            };

            // Wrap promise to track completion
            const wrappedPromise = taskPromise
              .then((result) => {
                this.activeCount--;
                pool.activeTasks--;
                this.totalCompleted++;
                completedNodes.add(node.id);
                results.set(node.id, result);
                this.bus.publish("fleet.task.completed", { nodeId: node.id, poolId: pool.pool.poolId, result });
                return result;
              })
              .catch((error) => {
                this.activeCount--;
                pool.activeTasks--;
                this.totalFailed++;
                this.bus.publish("fleet.task.failed", { nodeId: node.id, poolId: pool.pool.poolId, error: error.message });
                throw error;
              });

            inProgress.set(node.id, { ...scheduledTask, promise: wrappedPromise });

            // Process completions
            this.processCompletions(inProgress, completedNodes, readyQueue, adj, inDegree, nodeMap);
          }

          // Wait for at least one task to complete if we have in-progress tasks
          if (inProgress.size > 0) {
            await Promise.race(Array.from(inProgress.values()).map((t) => t.promise));
            this.processCompletions(inProgress, completedNodes, readyQueue, adj, inDegree, nodeMap);
          } else {
            hasPendingWork = false;
          }
        }

        this.pendingSchedules.delete(schedulePromise);

        if (this.shutdown) {
          reject(new Error("fleet shutdown during schedule"));
        } else {
          resolve(results);
        }
      };

      processQueue().catch((err) => {
        this.pendingSchedules.delete(schedulePromise);
        reject(err);
      });
    });

    return schedulePromise;
  }

  /**
   * Select an available pool that can execute the given node.
   * Prefers pools with matching capabilities.
   */
  private selectPool(node: TaskNode): PoolState | null {
    let bestPool: PoolState | null = null;
    let bestMatchScore = -1;

    for (const [, poolState] of this.pools) {
      // Check if pool has at least one required capability
      const hasCapability = node.requiredCapabilities.some((cap) => poolState.pool.capabilities.includes(cap));
      if (!hasCapability && node.requiredCapabilities.length > 0) {
        continue;
      }

      // Score based on number of matching capabilities
      const matchScore = node.requiredCapabilities.filter((cap) => poolState.pool.capabilities.includes(cap)).length;

      if (matchScore > bestMatchScore || (matchScore === bestMatchScore && poolState.activeTasks < (bestPool?.activeTasks ?? Infinity))) {
        bestMatchScore = matchScore;
        bestPool = poolState;
      }
    }

    return bestPool;
  }

  /**
   * Execute a single node using the pool's executor.
   */
  private async executeNode(node: TaskNode, poolId: string): Promise<unknown> {
    const poolState = this.pools.get(poolId);
    if (!poolState) {
      throw new Error(`pool not found: ${poolId}`);
    }
    return poolState.pool.executor.run(node);
  }

  /**
   * Process completed tasks, update in-degrees, and queue newly ready nodes.
   */
  private processCompletions(
    inProgress: Map<string, ScheduledTask>,
    completedNodes: Set<string>,
    readyQueue: TaskNode[],
    adj: Map<string, string[]>,
    inDegree: Map<string, number>,
    nodeMap: Map<string, TaskNode>
  ): void {
    const completed: string[] = [];

    for (const [nodeId, task] of inProgress) {
      // Check if promise is settled (we can't directly check, so we use a trick)
      // Since we await Promise.race, we know at least one completed
      // We'll check by trying to remove from inProgress after awaiting
    }

    // Actually, we handle completions in the promise chain above
    // This function is called after awaiting Promise.race
    // So we need to find which tasks completed by checking if they're no longer "active"
    // But since we decrement activeCount in the promise chain, we need another approach

    // Instead, let's check all in-progress tasks and see which nodes are in completedNodes
    for (const nodeId of completedNodes) {
      if (inProgress.has(nodeId)) {
        completed.push(nodeId);
      }
    }

    for (const nodeId of completed) {
      inProgress.delete(nodeId);
      const neighbors = adj.get(nodeId) ?? [];
      for (const neighborId of neighbors) {
        const newDegree = (inDegree.get(neighborId) ?? 0) - 1;
        inDegree.set(neighborId, newDegree);
        if (newDegree === 0) {
          const neighborNode = nodeMap.get(neighborId);
          if (neighborNode) {
            readyQueue.push(neighborNode);
          }
        }
      }
    }
  }

  /**
   * Get current fleet health status.
   * @returns FleetHealth object with aggregated metrics
   */
  getFleetHealth(): FleetHealth {
    return {
      pools: this.pools.size,
      activeCount: this.activeCount,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      shutdown: this.shutdown,
    };
  }

  /**
   * Shutdown the fleet supervisor.
   * Marks shutdown, rejects new schedule calls, waits for active tasks,
   * and clears the event bus.
   */
  async shutdownAll(): Promise<void> {
    this.shutdown = true;

    // Wait for all pending schedules to complete
    await Promise.allSettled(this.pendingSchedules);

    // Clear the event bus
    this.bus.clear();

    // Clear pools
    this.pools.clear();
  }

  /** Get the underlying AgentRegistry (for testing/inspection). */
  getRegistry(): AgentRegistry {
    return this.registry;
  }

  /** Get the underlying EventBus (for testing/inspection). */
  getBus(): EventBus {
    return this.bus;
  }
}