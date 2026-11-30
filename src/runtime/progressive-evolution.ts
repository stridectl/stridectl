import { createHash } from 'node:crypto';

export interface EvolutionGateEvidence {
  typecheckPassed: boolean;
  buildPassed: boolean;
  testsPassed: boolean;
  health: 'healthy' | 'degraded' | 'unknown' | string;
}

export interface EvolutionDecision {
  schemaVersion: 'stridectl-evolution/v1';
  fromStage: number;
  toStage: number;
  outcome: 'advance' | 'rollback' | 'hold';
  blockedReasons: string[];
  dryRun: boolean;
  decisionSha256: string;
}

export function evaluateStageAdvancement(
  fromStage: number,
  toStage: number,
  evidence: EvolutionGateEvidence,
  options: { dryRun?: boolean; allowRollback?: boolean } = {},
): EvolutionDecision {
  if (!Number.isInteger(fromStage) || fromStage < 0 || !Number.isInteger(toStage) || toStage < 0) {
    throw new RangeError('Stage numbers must be non-negative integers');
  }

  const dryRun = options.dryRun ?? true;
  const blockedReasons: string[] = [];

  if (toStage < fromStage) {
    if (!options.allowRollback) blockedReasons.push('rollback_not_authorized');
  } else if (toStage !== fromStage + 1) {
    blockedReasons.push(`non_sequential_stage:${fromStage}->${toStage}`);
  }

  if (toStage > fromStage) {
    if (!evidence.typecheckPassed) blockedReasons.push('gate_failed:typecheck');
    if (!evidence.buildPassed) blockedReasons.push('gate_failed:build');
    if (!evidence.testsPassed) blockedReasons.push('gate_failed:tests');
    if (evidence.health !== 'healthy') blockedReasons.push(`unhealthy_state:${evidence.health}`);
  }

  const outcome: EvolutionDecision['outcome'] =
    blockedReasons.length > 0 ? 'hold' : toStage < fromStage ? 'rollback' : 'advance';

  const decisionSha256 = createHash('sha256')
    .update(JSON.stringify({ fromStage, toStage, outcome, blockedReasons, dryRun }), 'utf8')
    .digest('hex');

  return {
    schemaVersion: 'stridectl-evolution/v1',
    fromStage,
    toStage,
    outcome,
    blockedReasons,
    dryRun,
    decisionSha256,
  };
}
