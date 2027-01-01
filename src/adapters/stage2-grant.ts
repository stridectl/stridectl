// L2D v2.1 Stage 2 grant. No env-only escape; grant must carry lease/fencing/allowlist/worktree/report binding.
export interface Stage2Grant {
  authorized: boolean;
  lease_id: string;
  fencing_generation: number;
  allowlist_sha256: string;
  worktree_path: string;
  worktree_branch: string;
  base_HEAD: string;
  report_hash: string;
  expires_at: string;
}

export function assertStage2Grant(grant: unknown, expected?: {
  lease_id: string;
  fencing_generation: number;
  allowlist_sha256: string;
  worktree_path: string;
  worktree_branch: string;
  base_HEAD: string;
  report_hash: string;
}): asserts grant is Stage2Grant {
  if (!grant || typeof grant !== 'object') throw new Error('stage2_grant_missing')
  const g = grant as Stage2Grant
  if (g.authorized !== true) throw new Error('stage2_grant_not_authorized')
  if (g.lease_id !== expected?.lease_id) throw new Error('stage2_grant_lease_mismatch')
  if (g.fencing_generation !== expected?.fencing_generation) throw new Error('stage2_grant_fencing_mismatch')
  if (g.allowlist_sha256 !== expected?.allowlist_sha256) throw new Error('stage2_grant_allowlist_mismatch')
  if (g.worktree_path !== expected?.worktree_path) throw new Error('stage2_grant_worktree_path_mismatch')
  if (g.worktree_branch !== expected?.worktree_branch) throw new Error('stage2_grant_worktree_branch_mismatch')
  if (g.base_HEAD !== expected?.base_HEAD) throw new Error('stage2_grant_base_head_mismatch')
  if (g.report_hash !== expected?.report_hash) throw new Error('stage2_grant_report_hash_mismatch')
  if (new Date(g.expires_at).getTime() <= Date.now()) throw new Error('stage2_grant_expired')
}
