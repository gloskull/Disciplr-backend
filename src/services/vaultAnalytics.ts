import type { PersistedVault } from '../types/vaults.js';
import type { MilestoneAggregate } from './analyticsBatchLoader.js';

export type VaultPerformanceStatus = 'on_track' | 'at_risk' | 'completed' | 'failed';

export interface VaultPerformanceMetrics {
  vault_id: string;
  status: string;
  performance: VaultPerformanceStatus;
  milestoneCount: number;
  completedMilestones: number;
  completionRatio: number;
  verifiedAmount: string;
  releasedAmount: string;
  daysToDeadline: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Computes progress from the persisted milestone aggregate. Monetary values
 * remain exact decimal strings; verified funds are the actual amounts of
 * completed milestones, not an estimated fraction of the vault total.
 */
export function getVaultPerformance(
  vault: PersistedVault,
  milestoneAgg?: MilestoneAggregate | null,
  now: Date = new Date(),
): VaultPerformanceMetrics {
  const dbCount = milestoneAgg?.milestoneCount ?? 0;
  const memCount = Array.isArray(vault.milestones) ? vault.milestones.length : 0;
  const milestoneCount = Math.max(dbCount, memCount);
  const completedMilestones = milestoneAgg?.completedMilestones ?? 0;
  const completionRatio =
    milestoneCount > 0
      ? Math.min(1, Math.max(0, completedMilestones / milestoneCount))
      : vault.status === 'completed'
        ? 1
        : 0;

  const startMs = new Date(vault.startDate).getTime();
  const endMs = new Date(vault.endDate).getTime();
  const nowMs = now.getTime();
  const daysToDeadline = Number.isFinite(endMs)
    ? Math.ceil((endMs - nowMs) / DAY_MS)
    : 0;

  let performance: VaultPerformanceStatus = 'on_track';
  if (vault.status === 'completed') {
    performance = 'completed';
  } else if (vault.status === 'failed' || vault.status === 'cancelled') {
    performance = 'failed';
  } else {
    const duration = endMs - startMs;
    const elapsedRatio =
      Number.isFinite(duration) && duration > 0
        ? Math.min(1, Math.max(0, (nowMs - startMs) / duration))
        : 0;
    if (
      (milestoneCount > 0 && elapsedRatio - completionRatio > 0.25) ||
      (Number.isFinite(endMs) && nowMs > endMs && completionRatio < 1)
    ) {
      performance = 'at_risk';
    }
  }

  const verifiedAmount =
    milestoneCount > 0
      ? String(milestoneAgg?.verifiedAmount ?? '0')
      : vault.status === 'completed'
        ? String(vault.amount ?? '0')
        : '0';
  const releasedAmount =
    vault.status === 'completed' ? String(vault.amount ?? '0') : '0';

  return {
    vault_id: vault.id,
    status: vault.status,
    performance,
    milestoneCount,
    completedMilestones,
    completionRatio: Number(completionRatio.toFixed(4)),
    verifiedAmount,
    releasedAmount,
    daysToDeadline,
  };
}
