/**
 * Co-CLI Stage 4 — Production Execution Supervisor & Permission Governance.
 *
 * Provides:
 * - Concurrent session admission control (`maxConcurrent`).
 * - Lifecycle supervision: persists `running` -> `completed` | `cancelled` | `failed`
 *   session records with aggregated token/cost telemetry.
 * - Permission policy evaluation (`always` / `reject` / `prompt`) scoped to session history.
 * - Graceful `shutdownAll()` cleanup of active backend executions.
 */
import { homedir } from "node:os";
import type {
  AIBackendAdapter,
  AIEvent,
  AIExecution,
  AIRequest,
} from "../adapters/contract.js";
import {
  saveSessionRecord,
  type SessionRecord,
  type SessionTelemetrySummary,
} from "./sessions.js";

export type PermissionPolicyResult = "allow" | "deny" | "prompt";

/**
 * Evaluate a tool permission request against a session's persisted permission ledger.
 * Most recent `always` or `reject` decision for the tool takes precedence; `once`
 * does not auto-approve future invocations.
 */
export function evaluatePermissionPolicy(
  session: Pick<SessionRecord, "permissions">,
  tool: string
): PermissionPolicyResult {
  const entries = (session.permissions ?? []).filter((p) => p.tool === tool);
  for (let i = entries.length - 1; i >= 0; i--) {
    const decision = entries[i]!.decision;
    if (decision === "always") return "allow";
    if (decision === "reject") return "deny";
  }
  return "prompt";
}

export interface SupervisedRunResult {
  execution: AIExecution;
  session: SessionRecord;
  events: AIEvent[];
}

export interface SupervisorHealth {
  activeCount: number;
  maxConcurrent: number;
  totalCompleted: number;
  totalFailed: number;
  totalCancelled: number;
  avgDurationMs: number;
}

export interface RunOptions {
  onEvent?: (event: AIEvent) => void;
  /** Optional execution-boundary permission gate evaluated before spawning. */
  permissionGate?: {
    requiredTools?: string[];
    session?: Pick<SessionRecord, "permissions">;
  };
}

export class ExecutionSupervisor {
  private readonly maxConcurrent: number;
  private readonly homeDir: string;
  private readonly active = new Map<
    string,
    { adapter: AIBackendAdapter; execution: AIExecution }
  >();
  private totalCompleted = 0;
  private totalFailed = 0;
  private totalCancelled = 0;
  private totalDurationMs = 0;

  constructor(options: { maxConcurrent?: number; homeDir?: string } = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 4);
    this.homeDir = options.homeDir ?? homedir();
  }

  get activeCount(): number {
    return this.active.size;
  }

  getHealth(): SupervisorHealth {
    const finished =
      this.totalCompleted + this.totalFailed + this.totalCancelled;
    return {
      activeCount: this.active.size,
      maxConcurrent: this.maxConcurrent,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      totalCancelled: this.totalCancelled,
      avgDurationMs: finished > 0 ? Math.round(this.totalDurationMs / finished) : 0,
    };
  }

  async run(
    adapter: AIBackendAdapter,
    request: AIRequest,
    onEventOrOptions?: ((event: AIEvent) => void) | RunOptions
  ): Promise<SupervisedRunResult> {
    const opts: RunOptions =
      typeof onEventOrOptions === "function"
        ? { onEvent: onEventOrOptions }
        : onEventOrOptions ?? {};

    // Execution-boundary permission enforcement (fail closed before spawning).
    if (opts.permissionGate?.requiredTools?.length && opts.permissionGate.session) {
      for (const tool of opts.permissionGate.requiredTools) {
        const verdict = evaluatePermissionPolicy(opts.permissionGate.session, tool);
        if (verdict === "deny") {
          throw new Error(`permission_denied:${tool}`);
        }
      }
    }

    if (this.active.size >= this.maxConcurrent) {
      throw new Error(
        `concurrency_limit_exceeded:${this.active.size}/${this.maxConcurrent}`
      );
    }

    const startMs = Date.now();
    const execution = await adapter.execute(request);
    this.active.set(execution.executionId, { adapter, execution });

    const telemetry: SessionTelemetrySummary = {
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    const record: SessionRecord = {
      sessionId: execution.executionId,
      backendId: adapter.id,
      workspace: request.workspace?.name ?? "default",
      status: "running",
      pid: execution.pid ?? null,
      startedAt: execution.startedAt ?? new Date().toISOString(),
      endedAt: null,
      eventCount: 0,
      telemetry,
      permissions: [],
    };
    const initSave = saveSessionRecord(record, this.homeDir);

    const events: AIEvent[] = [];
    let finalStatus: SessionRecord["status"] = "completed";

    try {
      for await (const ev of adapter.stream(execution)) {
        events.push(ev);
        record.eventCount = events.length;

        if (ev.type === "telemetry") {
          const p = ev.payload;
          telemetry.inputTokens += Number(p.inputTokens ?? 0) || 0;
          telemetry.outputTokens += Number(p.outputTokens ?? 0) || 0;
          telemetry.costUsd += Number(p.costUsd ?? 0) || 0;
        } else if (ev.type === "error") {
          const code = String(ev.payload.code ?? "");
          if (code === "cancelled" || code === "timeout") {
            finalStatus = "cancelled";
          } else {
            finalStatus = "failed";
          }
        } else if (ev.type === "done") {
          const exitCode = ev.payload.exitCode;
          if (
            finalStatus === "completed" &&
            typeof exitCode === "number" &&
            exitCode !== 0
          ) {
            finalStatus = "failed";
          }
        }

        if (opts.onEvent) opts.onEvent(ev);
      }
    } catch {
      finalStatus = "failed";
    } finally {
      await initSave.catch(() => {});
      this.active.delete(execution.executionId);
      const durationMs = Math.max(0, Date.now() - startMs);
      this.totalDurationMs += durationMs;
      if (finalStatus === "completed") this.totalCompleted += 1;
      else if (finalStatus === "cancelled") this.totalCancelled += 1;
      else this.totalFailed += 1;
      record.status = finalStatus;
      record.durationMs = durationMs;
      record.endedAt = new Date().toISOString();
      await saveSessionRecord(record, this.homeDir);
    }

    return { execution, session: record, events };
  }

  async shutdownAll(): Promise<void> {
    const entries = [...this.active.values()];
    await Promise.allSettled(
      entries.map(({ adapter, execution }) => adapter.terminate(execution))
    );
    this.active.clear();
  }
}
