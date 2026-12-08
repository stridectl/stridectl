/**
 * MAH-009 — Resource Quota Enforcer
 *
 * Per-agent quota enforcement for tokens, cost, request rate (RPM), and concurrency.
 * All clocks are injectable for deterministic testing; no external I/O.
 */

export interface QuotaLimits {
  maxTokens?: number;
  maxCostUsd?: number;
  maxRequestsPerMinute?: number;
  maxConcurrent?: number;
}

export interface QuotaError extends Error {
  code: "quota_exceeded";
  agentId: string;
  dimension: "tokens" | "cost" | "rpm" | "concurrency";
  limit: number;
  current: number;
  requested: number;
}

export interface QuotaReservation {
  id: string;
  agentId: string;
  tokens: number;
  costUsd: number;
  createdAt: number;
  active: boolean;
}

interface AgentState {
  limits: QuotaLimits;
  consumedTokens: number;
  consumedCostUsd: number;
  requestTimestamps: number[];
  activeReservations: Map<string, QuotaReservation>;
  reservedTokens: number;
  reservedCostUsd: number;
}

function generateId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function createQuotaError(
  agentId: string,
  dimension: QuotaError["dimension"],
  limit: number,
  current: number,
  requested: number
): QuotaError {
  const message = `quota_exceeded:${dimension} limit=${limit} current=${current} requested=${requested} agent=${agentId}`;
  const error = new Error(message) as QuotaError;
  error.code = "quota_exceeded";
  error.agentId = agentId;
  error.dimension = dimension;
  error.limit = limit;
  error.current = current;
  error.requested = requested;
  return error;
}

function getOrCreateState(states: Map<string, AgentState>, agentId: string): AgentState {
  let state = states.get(agentId);
  if (!state) {
    state = {
      limits: {},
      consumedTokens: 0,
      consumedCostUsd: 0,
      requestTimestamps: [],
      activeReservations: new Map(),
      reservedTokens: 0,
      reservedCostUsd: 0,
    };
    states.set(agentId, state);
  }
  return state;
}

function pruneRequestWindow(timestamps: number[], windowStart: number): void {
  while (timestamps.length > 0 && timestamps[0] < windowStart) {
    timestamps.shift();
  }
}

export class QuotaEnforcer {
  private readonly states = new Map<string, AgentState>();
  private readonly nowFn: () => number;

  constructor(options?: { nowFn?: () => number }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  setLimits(agentId: string, limits: QuotaLimits): void {
    const state = getOrCreateState(this.states, agentId);
    state.limits = { ...limits };
  }

  getLimits(agentId: string): QuotaLimits | undefined {
    const state = this.states.get(agentId);
    return state?.limits;
  }

  reserve(
    agentId: string,
    request: { tokens?: number; costUsd?: number; requests?: number } = {},
    options?: { nowFn?: () => number }
  ): QuotaReservation {
    const now = (options?.nowFn ?? this.nowFn)();
    const state = getOrCreateState(this.states, agentId);
    const limits = state.limits;

    const requestedTokens = request.tokens ?? 0;
    const requestedCostUsd = request.costUsd ?? 0;
    const requestedRequests = request.requests ?? 1;

    // Check token limit
    if (limits.maxTokens !== undefined) {
      const projectedTokens = state.consumedTokens + state.reservedTokens + requestedTokens;
      if (projectedTokens > limits.maxTokens) {
        throw createQuotaError(
          agentId,
          "tokens",
          limits.maxTokens,
          state.consumedTokens + state.reservedTokens,
          requestedTokens
        );
      }
    }

    // Check cost limit
    if (limits.maxCostUsd !== undefined) {
      const projectedCost = state.consumedCostUsd + state.reservedCostUsd + requestedCostUsd;
      if (projectedCost > limits.maxCostUsd) {
        throw createQuotaError(
          agentId,
          "cost",
          limits.maxCostUsd,
          state.consumedCostUsd + state.reservedCostUsd,
          requestedCostUsd
        );
      }
    }

    // Check RPM limit (sliding window)
    if (limits.maxRequestsPerMinute !== undefined) {
      const windowStart = now - 60_000;
      pruneRequestWindow(state.requestTimestamps, windowStart);
      const currentInWindow = state.requestTimestamps.length;
      if (currentInWindow + requestedRequests > limits.maxRequestsPerMinute) {
        throw createQuotaError(
          agentId,
          "rpm",
          limits.maxRequestsPerMinute,
          currentInWindow,
          requestedRequests
        );
      }
    }

    // Check concurrency limit
    if (limits.maxConcurrent !== undefined) {
      let activeCount = 0;
      for (const reservation of state.activeReservations.values()) {
        if (reservation.active) activeCount++;
      }
      if (activeCount + 1 > limits.maxConcurrent) {
        throw createQuotaError(agentId, "concurrency", limits.maxConcurrent, activeCount, 1);
      }
    }

    // Create reservation
    const reservation: QuotaReservation = {
      id: generateId(),
      agentId,
      tokens: requestedTokens,
      costUsd: requestedCostUsd,
      createdAt: now,
      active: true,
    };

    // Update state
    state.reservedTokens += requestedTokens;
    state.reservedCostUsd += requestedCostUsd;
    for (let i = 0; i < requestedRequests; i++) {
      state.requestTimestamps.push(now);
    }
    state.activeReservations.set(reservation.id, reservation);

    return reservation;
  }

  consume(
    reservationId: string,
    actual?: { tokens?: number; costUsd?: number }
  ): void {
    // Find the reservation across all agents
    let foundState: AgentState | undefined;
    let foundReservation: QuotaReservation | undefined;

    for (const state of this.states.values()) {
      const reservation = state.activeReservations.get(reservationId);
      if (reservation) {
        foundState = state;
        foundReservation = reservation;
        break;
      }
    }

    if (!foundState || !foundReservation) {
      throw new Error(`reservation_not_found:${reservationId}`);
    }

    if (!foundReservation.active) {
      throw new Error(`reservation_not_active:${reservationId}`);
    }

    const actualTokens = actual?.tokens ?? foundReservation.tokens;
    const actualCostUsd = actual?.costUsd ?? foundReservation.costUsd;

    // Adjust reserved vs consumed
    foundState.reservedTokens -= foundReservation.tokens;
    foundState.reservedCostUsd -= foundReservation.costUsd;
    foundState.consumedTokens += actualTokens;
    foundState.consumedCostUsd += actualCostUsd;

    // Release concurrency slot but keep reservation for idempotency checks
    foundReservation.active = false;
  }

  release(reservationId: string): void {
    // Find the reservation across all agents
    let foundState: AgentState | undefined;
    let foundReservation: QuotaReservation | undefined;

    for (const state of this.states.values()) {
      const reservation = state.activeReservations.get(reservationId);
      if (reservation) {
        foundState = state;
        foundReservation = reservation;
        break;
      }
    }

    if (!foundState || !foundReservation) {
      throw new Error(`reservation_not_found:${reservationId}`);
    }

    if (!foundReservation.active) {
      throw new Error(`reservation_not_active:${reservationId}`);
    }

    // Refund reserved amounts
    foundState.reservedTokens -= foundReservation.tokens;
    foundState.reservedCostUsd -= foundReservation.costUsd;

    // Release concurrency slot but keep reservation for idempotency checks
    foundReservation.active = false;
  }

  getUsage(agentId: string): {
    tokens: number;
    costUsd: number;
    requestsLastMinute: number;
    activeReservations: number;
    reservedTokens: number;
    reservedCostUsd: number;
  } {
    const state = this.states.get(agentId);
    if (!state) {
      return {
        tokens: 0,
        costUsd: 0,
        requestsLastMinute: 0,
        activeReservations: 0,
        reservedTokens: 0,
        reservedCostUsd: 0,
      };
    }

    const now = this.nowFn();
    const windowStart = now - 60_000;
    const recentRequests = state.requestTimestamps.filter((ts) => ts >= windowStart).length;

    // Count only active reservations for concurrency tracking
    let activeCount = 0;
    for (const reservation of state.activeReservations.values()) {
      if (reservation.active) activeCount++;
    }

    return {
      tokens: state.consumedTokens,
      costUsd: state.consumedCostUsd,
      requestsLastMinute: recentRequests,
      activeReservations: activeCount,
      reservedTokens: state.reservedTokens,
      reservedCostUsd: state.reservedCostUsd,
    };
  }

  reset(agentId?: string): void {
    if (agentId) {
      this.states.delete(agentId);
    } else {
      this.states.clear();
    }
  }
}