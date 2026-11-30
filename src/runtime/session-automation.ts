import { createHash } from 'node:crypto';

export type AutomationAction = 'compact' | 'rotate' | 'archive' | 'skip';

export interface AutomationSessionInput {
  sessionId: string;
  state: 'idle' | 'working' | 'stale' | 'archived' | string;
  turnCount: number;
  lastActiveAtMs: number;
}

export interface SessionAutomationPolicy {
  maxTurns: number;
  maxIdleMs: number;
  dryRun?: boolean;
}

export interface SessionAutomationDecision {
  sessionId: string;
  action: AutomationAction;
  reason: string;
  dryRun: boolean;
  idempotencyKey: string;
}

export function evaluateSessionAutomation(
  sessions: AutomationSessionInput[],
  policy: SessionAutomationPolicy,
  nowMs: number = Date.now(),
): SessionAutomationDecision[] {
  if (!Number.isInteger(policy.maxTurns) || policy.maxTurns <= 0) {
    throw new RangeError(`maxTurns must be a positive integer, got ${policy.maxTurns}`);
  }
  if (!Number.isFinite(policy.maxIdleMs) || policy.maxIdleMs <= 0) {
    throw new RangeError(`maxIdleMs must be a positive number, got ${policy.maxIdleMs}`);
  }

  const dryRun = policy.dryRun ?? true;
  const sorted = [...sessions].sort((a, b) =>
    a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0,
  );

  return sorted.map((s) => {
    let action: AutomationAction = 'skip';
    let reason = 'within_thresholds';

    if (!s || typeof s.sessionId !== 'string' || !s.sessionId) {
      action = 'skip';
      reason = 'invalid_session_id';
    } else if (s.state === 'working') {
      action = 'skip';
      reason = 'in_flight_protected';
    } else if (s.state !== 'idle' && s.state !== 'stale' && s.state !== 'archived') {
      action = 'skip';
      reason = `invalid_state:${s.state}`;
    } else if (s.state === 'archived') {
      action = 'skip';
      reason = 'already_archived';
    } else if (s.state === 'stale' || nowMs - s.lastActiveAtMs >= policy.maxIdleMs) {
      action = 'archive';
      reason = 'idle_ttl_exceeded';
    } else if (s.turnCount >= policy.maxTurns) {
      action = 'compact';
      reason = 'turn_threshold_reached';
    }

    const idempotencyKey = createHash('sha256')
      .update(`${s?.sessionId ?? 'unknown'}:${action}:${reason}:${s?.turnCount ?? 0}`, 'utf8')
      .digest('hex');

    return {
      sessionId: String(s?.sessionId ?? ''),
      action,
      reason,
      dryRun,
      idempotencyKey,
    };
  });
}
