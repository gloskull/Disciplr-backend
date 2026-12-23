import { db as defaultDb } from '../db/database.js'

export interface VaultAggregate {
  vaultId: string
  status: string
  amount: string
  milestoneCount: number
  completedMilestones: number
}

export interface MilestoneAggregate {
  vaultId: string
  milestoneCount: number
  completedMilestones: number
  pendingMilestones: number
  /** Exact sum of milestone amounts whose status is completed. */
  verifiedAmount: string
}

export interface OrgVaultAnalytics {
  totalVaults: number
  activeVaults: number
  completedVaults: number
  failedVaults: number
  totalLockedCapital: string
  successRate: number
  totalMilestones: number
  completedMilestones: number
}

// Async query interface compatible with pg.Pool.
// pg.Pool.query(text, params) returns Promise<{ rows }> — this matches.
export interface DbLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>
}

/**
 * Request-scoped batch loader that coalesces per-vault and per-milestone reads
 * into single IN-clause queries, eliminating N+1 patterns in analytics aggregation.
 *
 * Lifecycle: create one instance per request/operation, call load* methods with
 * any number of keys, and results are fetched in a single batched query per key set.
 * The loader deduplicates keys and caches results within the same instance, so
 * repeated lookups within one request are free. Never reuse across requests to
 * prevent cross-tenant data leakage.
 *
 * @param db - Optional db override; defaults to the module-level singleton.
 *             Inject a test database to keep unit tests hermetic.
 */
export class AnalyticsBatchLoader {
  private readonly db: DbLike
  private vaultCache = new Map<string, VaultAggregate>()
  private milestoneCache = new Map<string, MilestoneAggregate>()
  private _queryCount = 0

  constructor(db: DbLike = defaultDb) {
    this.db = db
  }

  /** Number of DB queries issued (for test verification). */
  get queries(): number {
    return this._queryCount
  }

  /**
   * Load vault aggregates for a set of vault IDs in one query.
   * Deduplicates keys; already-cached keys do not trigger additional queries.
   */
  async loadVaults(vaultIds: string[]): Promise<Map<string, VaultAggregate>> {
    const unique = [...new Set(vaultIds)]
    const uncached = unique.filter((id) => !this.vaultCache.has(id))

    if (uncached.length > 0) {
      const placeholders = uncached.map((_, i) => `$${i + 1}`).join(',')
      const { rows } = await this.db.query(
        `SELECT
            v.id          AS vaultId,
            v.status,
            v.amount,
            COUNT(m.id)   AS milestoneCount,
            SUM(CASE WHEN m.status = 'completed' THEN 1 ELSE 0 END) AS completedMilestones
          FROM vaults v
          LEFT JOIN milestones m ON m.vault_id = v.id
          WHERE v.id IN (${placeholders})
          GROUP BY v.id, v.status, v.amount`,
        uncached,
      )

      this._queryCount++

      for (const row of rows as VaultAggregate[]) {
        this.vaultCache.set(row.vaultId, {
          vaultId: row.vaultId,
          status: row.status,
          amount: row.amount,
          milestoneCount: Number(row.milestoneCount),
          completedMilestones: Number(row.completedMilestones),
        })
      }
    }

    const result = new Map<string, VaultAggregate>()
    for (const id of unique) {
      const hit = this.vaultCache.get(id)
      if (hit) result.set(id, hit)
    }
    return result
  }

  /**
   * Load milestone aggregates grouped by vault for a set of vault IDs in one query.
   */
  async loadMilestones(vaultIds: string[]): Promise<Map<string, MilestoneAggregate>> {
    const unique = [...new Set(vaultIds)]
    const uncached = unique.filter((id) => !this.milestoneCache.has(id))

    if (uncached.length > 0) {
      const placeholders = uncached.map((_, i) => `$${i + 1}`).join(',')
      const { rows } = await this.db.query(
        `SELECT
            vault_id      AS vaultId,
            COUNT(*)      AS milestoneCount,
            SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completedMilestones,
            SUM(CASE WHEN status = 'pending'   THEN 1 ELSE 0 END) AS pendingMilestones,
            COALESCE(SUM(CASE WHEN status = 'completed' THEN amount::numeric ELSE 0 END), 0)::text AS verifiedAmount
          FROM milestones
          WHERE vault_id IN (${placeholders})
          GROUP BY vault_id`,
        uncached,
      )

      this._queryCount++

      for (const row of rows as MilestoneAggregate[]) {
        this.milestoneCache.set(row.vaultId, {
          vaultId: row.vaultId,
          milestoneCount: Number(row.milestoneCount),
          completedMilestones: Number(row.completedMilestones),
          pendingMilestones: Number(row.pendingMilestones),
          verifiedAmount: String(row.verifiedAmount ?? '0'),
        })
      }

      // Vaults with no milestones won't appear in results — fill zeros so callers
      // get a defined value for every requested ID.
      for (const id of uncached) {
        if (!this.milestoneCache.has(id)) {
          this.milestoneCache.set(id, {
            vaultId: id,
            milestoneCount: 0,
            completedMilestones: 0,
            pendingMilestones: 0,
            verifiedAmount: '0',
          })
        }
      }
    }

    const result = new Map<string, MilestoneAggregate>()
    for (const id of unique) {
      const hit = this.milestoneCache.get(id)
      if (hit) result.set(id, hit)
    }
    return result
  }
}


/**
 * Add decimal strings without converting monetary values through IEEE-754.
 * PostgreSQL numeric values are returned as decimal strings; preserving them
 * here prevents rounding when analytics spans multiple vaults.
 */
export function sumDecimalStrings(values: readonly (string | number | null | undefined)[]): string {
  const parsed = values.map((raw) => {
    const value = String(raw ?? '0').trim();
    const match = /^([+-]?)(\\d+)(?:\\.(\\d*))?$/.exec(value);
    if (!match) throw new TypeError(`Invalid decimal amount: ${value}`);
    return {
      negative: match[1] === '-',
      whole: match[2],
      fraction: match[3] ?? '',
    };
  });

  const scale = parsed.reduce((max, item) => Math.max(max, item.fraction.length), 0);
  let total = 0n;
  for (const item of parsed) {
    const digits = item.whole + item.fraction.padEnd(scale, '0');
    const coefficient = BigInt(digits || '0');
    total += item.negative ? -coefficient : coefficient;
  }

  const negative = total < 0n;
  const absolute = negative ? -total : total;
  const padded = absolute.toString().padStart(scale + 1, '0');
  const whole = scale > 0 ? padded.slice(0, -scale) : padded;
  const fraction = scale > 0 ? padded.slice(-scale).replace(/0+$/, '') : '';
  const result = fraction ? `${whole}.${fraction}` : whole;
  return negative && absolute !== 0n ? `-${result}` : result;
}

/**
 * Compute a point-in-time analytics snapshot for a set of vault IDs
 * using the batch loader. Uses Postgres-compatible parameterised queries.
 */
export async function getOrgAnalyticsBatched(
  vaultIds: string[],
  db?: DbLike,
): Promise<OrgVaultAnalytics> {
  if (vaultIds.length === 0) {
    return {
      totalVaults: 0,
      activeVaults: 0,
      completedVaults: 0,
      failedVaults: 0,
      totalLockedCapital: '0',
      successRate: 0,
      totalMilestones: 0,
      completedMilestones: 0,
    }
  }

  const loader = new AnalyticsBatchLoader(db)
  const vaults = await loader.loadVaults(vaultIds)
  const milestones = await loader.loadMilestones(vaultIds)

  let totalVaults = 0
  let activeVaults = 0
  let completedVaults = 0
  let failedVaults = 0
  const lockedAmounts: string[] = []
  let totalMilestones = 0
  let completedMilestones = 0

  for (const v of vaults.values()) {
    totalVaults++
    if (v.status === 'active') activeVaults++
    else if (v.status === 'completed') completedVaults++
    else if (v.status === 'failed') failedVaults++
    if (v.status === 'active') lockedAmounts.push(v.amount)
  }

  for (const m of milestones.values()) {
    totalMilestones += m.milestoneCount
    completedMilestones += m.completedMilestones
  }

  const resolvedVaults = completedVaults + failedVaults
  const successRate = resolvedVaults > 0 ? completedVaults / resolvedVaults : 0

  return {
    totalVaults,
    activeVaults,
    completedVaults,
    failedVaults,
    totalLockedCapital: sumDecimalStrings(lockedAmounts),
    successRate,
    totalMilestones,
    completedMilestones,
  }
}

/** Factory: one loader per request scope. */
export function createAnalyticsBatchLoader(db?: DbLike): AnalyticsBatchLoader {
  return new AnalyticsBatchLoader(db)
}
