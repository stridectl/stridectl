# Multi-Agent Headless Architecture Gap Matrix

**Generated from:** `stridectl` v0.3.0 (Co-CLI Stages 1–7 complete)  
**Scope:** Capabilities required for a multi-agent headless architecture atop the existing `AIBackendAdapter` contract and `ExecutionSupervisor`.  
**Evidence base:** `src/adapters/contract.ts`, `src/adapters/backends.ts`, `src/runtime/supervisor.ts`, `src/runtime/sessions.ts`, `docs/CO_CLI_ARCHITECTURE.md`.

---

## Capability Matrix

| # | Capability | Current Implementation (file/symbol refs) | Status | Gap & Impact |
|---|------------|-------------------------------------------|--------|--------------|
| 1 | **Unified Backend Adapter Contract** | `contract.ts:77-85` `AIBackendAdapter` interface (`discover`, `checkAuthentication`, `prepare`, `execute`, `stream`, `terminate`) | Implemented | Solid foundation; no gap. |
| 2 | **Multi-Backend Discovery & Auth** | `backends.ts:228-305` `discoverImpl()`, `checkAuthentication()` per backend; `runBackendDoctor()` aggregates all three | Implemented | Offline-safe, non-invasive; no gap. |
| 3 | **Headless Execution & JSONL Streaming** | `backends.ts:315-478` `execute()`, `stream()`, `terminate()`; `normalizeBackendLine()` normalizes stdout/stderr to `AIEvent[]` | Implemented | Bounded cancellation (`timeoutMs`, `AbortSignal`), SIGTERM→SIGKILL; no gap. |
| 4 | **Execution Supervision & Concurrency Control** | `supervisor.ts:68-210` `ExecutionSupervisor` (`maxConcurrent`, admission control, `shutdownAll()`) | Implemented | Single-supervisor scope; **gap: no multi-supervisor/fleet coordination**. |
| 5 | **Execution-Boundary Permission Gate** | `supervisor.ts:31-42` `evaluatePermissionPolicy()`; `supervisor.ts:112-120` gate in `run()` | Implemented | Session-scoped (`always`/`reject`/`prompt`); **gap: no cross-agent/cross-session policy inheritance or fleet-wide policies**. |
| 6 | **Atomic Session Persistence & Telemetry** | `sessions.ts` (referenced) `saveSessionRecord()`; `supervisor.ts:132-197` aggregates tokens/cost per session | Implemented | Per-session `0600` files; **gap: no shared/collective telemetry rollup or cross-session analytics**. |
| 7 | **Orphan Session Recovery** | `supervisor.ts:186-197` cleanup on failure; CLI `stridectl session recover` (roadmap) | Implemented | Recovers single `running`→`interrupted`; **gap: no distributed recovery for agent fleets**. |
| 8 | **Multi-Agent Orchestration / Task Decomposition** | — | **Missing** | No capability to decompose a high-level goal into sub-tasks, assign to specialized agents, or coordinate dependencies. |
| 9 | **Agent-to-Agent Communication / Event Bus** | — | **Missing** | No message passing, pub/sub, or shared memory between concurrent `AIExecution` instances. |
| 10 | **Shared Context / Cross-Agent Memory** | — | **Missing** | Each `execute()` is isolated; no mechanism to inject prior agent output as context for another agent. |
| 11 | **Dynamic Agent Spawning & Scaling** | `supervisor.ts:80-83` fixed `maxConcurrent` at construction | **Partial** | Can run N concurrent executions, but **no autoscaling, no agent-type-aware scheduling, no resource-aware placement**. |
| 12 | **Agent Specialization & Role Management** | `contract.ts:10-15` `BackendId` + `HeadlessCapability` only | **Partial** | Backend capabilities declared, but **no agent "role" abstraction (planner, coder, reviewer, etc.) or capability-based routing**. |
| 13 | **Cross-Agent Permission Governance** | `supervisor.ts:31-42` per-session only | **Missing** | No fleet-wide deny-lists, no hierarchical policies (org → project → agent), no audit trail across agents. |
| 14 | **Distributed Execution Supervision** | `supervisor.ts:50-58` `SupervisorHealth` (single instance) | **Missing** | No fleet health aggregate, no leader election, no cross-supervisor `shutdownAll()`. |
| 15 | **Collective Decision Making / Consensus** | — | **Missing** | No voting, quorum, or agreement protocols among agents. |
| 16 | **Load Balancing & Work Stealing** | `supervisor.ts:122-126` simple admission control | **Missing** | No queue priority, no work stealing, no backend-aware affinity scheduling. |
| 17 | **Fault Tolerance & Agent Failure Recovery** | `backends.ts:451-478` `terminate()` with SIGTERM→SIGKILL | **Partial** | Single-execution cleanup only; **no retry policies, no checkpoint/restart, no dead-letter queue for failed sub-tasks**. |
| 18 | **Fleet Observability & Distributed Tracing** | `supervisor.ts:89-100` `getHealth()` per supervisor | **Missing** | No correlation IDs across agents, no distributed trace aggregation, no real-time fleet dashboard data source. |
| 19 | **Resource Quota Management Per Agent** | `contract.ts:56-57` `timeoutMs` per request | **Partial** | Per-execution timeout only; **no token/cost budgets per agent, no rate limiting, no GPU/memory quotas**. |
| 20 | **Agent Capability Discovery & Matching** | `contract.ts:23` `headlessCapabilities` in `BackendInfo` | **Partial** | Static backend capabilities known; **no dynamic capability advertisement, no "agent registry" for task-to-agent matching**. |

---

## Prioritized Follow-Up Implementation Slices

### P1 — Foundational Multi-Agent Primitives (Bounded, Testable)

| Slice ID | Title | Scope | Acceptance Criteria (Testable) |
|----------|-------|-------|--------------------------------|
| **MAH-001** | **Agent Registry & Capability Index** | New `src/runtime/registry.ts`: in-memory registry keyed by `agentId` storing `{ backendId, capabilities, status, metadata }`; `registerAgent()`, `unregisterAgent()`, `findAgents(capability)`, `getAgent(agentId)`. | • Unit tests: register 3 agents with different capabilities; query by capability returns correct subset; unregister removes cleanly.<br>• Integration: `ExecutionSupervisor` constructs registry on startup; `run()` auto-registers execution as transient agent. |
| **MAH-002** | **Inter-Agent Message Bus** | New `src/runtime/bus.ts`: `EventBus` with `publish(topic, payload)`, `subscribe(topic, handler)`, `requestReply(topic, payload, timeoutMs)`; topic namespace `agent.<agentId>.*` + `fleet.*`. | • Unit tests: pub/sub delivers to all subscribers; request/reply resolves with payload or rejects on timeout.<br>• No external deps; pure in-process `EventEmitter`-style. |
| **MAH-003** | **Shared Context Store** | New `src/runtime/context.ts`: `ContextStore` with `put(key, value, ttlMs?)`, `get(key)`, `delete(key)`, `snapshot()`; optional persistence to `~/.stridectl/context/`. | • Unit tests: put/get/delete round-trip; TTL expiry works; snapshot returns all non-expired keys.<br>• `AIRequest` gains optional `contextKeys?: string[]` to auto-inject at `execute()` time. |
| **MAH-004** | **Task Decomposition & Dependency Graph** | New `src/runtime/planner.ts`: `decompose(goal: string, availableCapabilities: string[]): TaskGraph` where `TaskGraph = { nodes: TaskNode[], edges: DepEdge[] }`; `TaskNode = { id, requiredCapabilities, prompt, assignedAgentId? }`. | • Unit tests: given goal "refactor module X" and capabilities `["codex", "opencode"]`, produces ≥2 nodes with correct capability requirements and dependency edge.<br>• Pure function; no LLM calls (deterministic template-based for v1). |
| **MAH-005** | **Fleet Supervisor (Multi-Supervisor Coordinator)** | Extend `ExecutionSupervisor` → new `FleetSupervisor` in `src/runtime/fleet.ts`: manages multiple `ExecutionSupervisor` instances (one per backend pool); `schedule(graph: TaskGraph)`, `getFleetHealth()`, `shutdownAll()`. | • Integration test: spawn 2 supervisors (opencode + codex), submit 4-task graph, all complete; `getFleetHealth()` aggregates `activeCount`, `totalCompleted`.<br>• Reuses existing `ExecutionSupervisor` unchanged. |

### P2 — Governance, Resilience & Observability (Bounded, Testable)

| Slice ID | Title | Scope | Acceptance Criteria (Testable) |
|----------|-------|-------|--------------------------------|
| **MAH-006** | **Cross-Agent Permission Policy Engine** | New `src/runtime/policy.ts`: `PolicyEngine` with `evaluate(agentId, tool, context): "allow"|"deny"|"prompt"`; policies loaded from `~/.stridectl/policies.yaml` (hierarchical: default → project → agent-type → agent-id). | • Unit tests: deny at project level overrides allow at default; agent-id policy wins; unknown tool → `prompt`.<br>• `ExecutionSupervisor.run()` delegates to `PolicyEngine` when `permissionGate.policyEngine` provided. |
| **MAH-007** | **Retry & Checkpoint Framework** | New `src/runtime/resilience.ts`: `withRetry(fn, policy)`, `CheckpointManager.save(agentId, state)`, `load(agentId)`; `ExecutionSupervisor` opt-in via `run({ resilience: { maxRetries, checkpointIntervalMs } })`. | • Unit tests: transient failure retries N times then fails; checkpoint saves/restores state map; idempotent re-run after crash. |
| **MAH-008** | **Distributed Trace Correlation** | Extend `AIEvent` (contract.ts:71-75) with optional `traceId`, `spanId`, `parentSpanId`; `FleetSupervisor` generates root `traceId` per `TaskGraph`; propagates via `AIRequest.extraArgs` or env. | • Unit tests: events from 3 agents in same graph share `traceId`; spans form valid tree.<br>• `stridectl telemetry --trace <traceId>` aggregates across session files. |
| **MAH-009** | **Resource Quota Enforcer** | New `src/runtime/quotas.ts`: `QuotaEnforcer` tracks per-agent `{ tokenBudget, costBudget, rateLimitRpm }`; `reserve(agentId, estimatedTokens)`, `consume(agentId, actualTokens)`, `release(agentId)`; integrates with `ExecutionSupervisor.run()`. | • Unit tests: reserve/consume/release updates budgets; exceeding budget throws `quota_exceeded` before spawn; rate limit delays dispatch. |
| **MAH-010** | **Agent Lifecycle CLI & API** | CLI: `stridectl agent list|spawn|pause|resume|terminate|logs`; API: `FleetSupervisor` exposes `spawnAgent(spec)`, `pauseAgent(agentId)`, `resumeAgent(agentId)`, `terminateAgent(agentId)`. | • Integration test: `spawnAgent` → appears in `list`; `pause` stops new tasks; `resume` continues; `terminate` cleans up; `logs` streams recent events. |

---

## Dependency Graph (P1 → P2)

```
MAH-001 (Registry) ──┬──→ MAH-002 (Bus) ──┬──→ MAH-005 (Fleet Supervisor)
                     │                    │
                     ├────→ MAH-003 (Context) ──┘
                     │
                     └────→ MAH-004 (Planner) ──→ MAH-005
                                                     │
MAH-006 (Policy) ──────────────────────────────────┤
MAH-007 (Resilience) ──────────────────────────────┤
MAH-008 (Tracing) ─────────────────────────────────┤
MAH-009 (Quotas) ──────────────────────────────────┤
MAH-010 (Agent CLI) ←───────────────────────────────┘
```

---

## Non-Goals (Explicitly Out of Scope)

- **LLM-based planning** — `MAH-004` uses deterministic templates; LLM planner is a separate epic.
- **Remote agent execution** — all agents run locally via existing `AIBackendAdapter`; distributed runtime is future work.
- **Custom backend adapters** — community adapters follow existing `AIBackendAdapter` contract (roadmap item).
- **Persistent agent identity** — agents are ephemeral per-execution in P1; persistent "agent personas" are P3+.

---

## Migration Notes

- **Zero breaking changes** to `AIBackendAdapter`, `ExecutionSupervisor`, or session persistence.
- All P1 slices are **additive**: new modules, optional integration points.
- `FleetSupervisor` composes `ExecutionSupervisor` (not inherit) — preserves single-supervisor use cases.
- Feature flags via `STRIDECTL_FLEET=1` env var for gradual rollout.