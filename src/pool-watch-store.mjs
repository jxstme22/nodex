import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.mjs';
import { CHECKPOINT_GRACE_HOURS, SURVIVAL_CHECKPOINT_DAYS } from './tools/pool-watch.mjs';

const DAY_MS = 86_400_000;
const MAX_WATCHES = 12;
const MAX_POOLS_PER_WATCH = 500;
const GRACE_MS = CHECKPOINT_GRACE_HOURS * 3_600_000;

const checkpointAt = (createdAtMs, days) => createdAtMs + days * DAY_MS;

function missingWatch() {
  return new AppError('Pool watch not found. Run discovery to start a watch.', { code: 'POOL_WATCH_NOT_FOUND', status: 404 });
}

export class PoolWatchStore {
  constructor(path, { now = () => new Date(), retentionDays = 90 } = {}) {
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 32 || retentionDays > 365) {
      throw new Error('Pool watch retention must be between 32 and 365 days.');
    }
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
    }
    this.now = now;
    this.retentionDays = retentionDays;
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;

        CREATE TABLE IF NOT EXISTS pool_watch_policies (
          owner_id TEXT NOT NULL,
          watch_id TEXT NOT NULL,
          policy_json TEXT NOT NULL,
          last_discovered_ms INTEGER NOT NULL,
          PRIMARY KEY (owner_id, watch_id)
        );

        CREATE TABLE IF NOT EXISTS pool_watch_pools (
          owner_id TEXT NOT NULL,
          watch_id TEXT NOT NULL,
          pool_address TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          first_seen_ms INTEGER NOT NULL,
          first_reserve_usd REAL NOT NULL CHECK (first_reserve_usd >= 0),
          first_request_id TEXT,
          last_refresh_attempt_ms INTEGER,
          PRIMARY KEY (owner_id, watch_id, pool_address),
          FOREIGN KEY (owner_id, watch_id) REFERENCES pool_watch_policies (owner_id, watch_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS pool_watch_checkpoints (
          owner_id TEXT NOT NULL,
          watch_id TEXT NOT NULL,
          pool_address TEXT NOT NULL,
          checkpoint_days INTEGER NOT NULL CHECK (checkpoint_days IN (7, 30)),
          observed_at_ms INTEGER NOT NULL,
          reserve_usd REAL NOT NULL CHECK (reserve_usd >= 0),
          request_id TEXT,
          PRIMARY KEY (owner_id, watch_id, pool_address, checkpoint_days),
          FOREIGN KEY (owner_id, watch_id, pool_address)
            REFERENCES pool_watch_pools (owner_id, watch_id, pool_address) ON DELETE CASCADE
        );
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  forOwner(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId.trim()) throw new Error('Pool watch owner is required.');
    return {
      now: this.now,
      recordDiscovery: (watchId, policy, candidates, evidence) => this.#recordDiscovery(ownerId, watchId, policy, candidates, evidence),
      report: (watchId) => this.#read(ownerId, watchId),
      due: (watchId) => this.#due(ownerId, watchId),
      recordCheckpoints: (watchId, requested, observations, evidence) => this.#recordCheckpoints(ownerId, watchId, requested, observations, evidence),
    };
  }

  #write(callback) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #cutoff(nowMs) {
    return nowMs - this.retentionDays * DAY_MS;
  }

  #prune(ownerId, cutoffMs) {
    this.db.prepare('DELETE FROM pool_watch_pools WHERE owner_id = ? AND first_seen_ms < ?').run(ownerId, cutoffMs);
    this.db.prepare('DELETE FROM pool_watch_policies WHERE owner_id = ? AND last_discovered_ms < ?').run(ownerId, cutoffMs);
  }

  #recordDiscovery(ownerId, watchId, policy, candidates, evidence) {
    const cutoffMs = this.#cutoff(this.now().getTime());
    return this.#write(() => {
      this.#prune(ownerId, cutoffMs);
      const policyQuery = this.db.prepare('SELECT 1 FROM pool_watch_policies WHERE owner_id = ? AND watch_id = ?');
      const countWatches = this.db.prepare('SELECT COUNT(*) AS count FROM pool_watch_policies WHERE owner_id = ?');
      if (!policyQuery.get(ownerId, watchId) && countWatches.get(ownerId).count >= MAX_WATCHES) {
        throw new AppError(`A customer can retain up to ${MAX_WATCHES} pool watches.`, { code: 'POOL_WATCH_LIMIT', status: 409 });
      }
      this.db.prepare(`
        INSERT INTO pool_watch_policies (owner_id, watch_id, policy_json, last_discovered_ms) VALUES (?, ?, ?, ?)
        ON CONFLICT (owner_id, watch_id)
        DO UPDATE SET last_discovered_ms = MAX(pool_watch_policies.last_discovered_ms, excluded.last_discovered_ms)
      `).run(ownerId, watchId, JSON.stringify(policy), evidence.observedAtMs);
      const countPools = this.db.prepare('SELECT COUNT(*) AS count FROM pool_watch_pools WHERE owner_id = ? AND watch_id = ?');
      const current = this.db.prepare(`
        SELECT 1 FROM pool_watch_pools WHERE owner_id = ? AND watch_id = ? AND pool_address = ?
      `);
      const insert = this.db.prepare(`
        INSERT INTO pool_watch_pools (owner_id, watch_id, pool_address, created_at_ms, first_seen_ms, first_reserve_usd, first_request_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      let trackedPoolCount = countPools.get(ownerId, watchId).count;
      const changes = [];
      const untracked = [];
      for (const pool of candidates) {
        if (current.get(ownerId, watchId, pool.address)) continue;
        if (trackedPoolCount >= MAX_POOLS_PER_WATCH) {
          untracked.push(pool.address);
          continue;
        }
        insert.run(ownerId, watchId, pool.address, Date.parse(pool.createdAt), evidence.observedAtMs, pool.liquidityUsd, evidence.requestId ?? null);
        trackedPoolCount++;
        changes.push({ kind: 'first_seen', poolAddress: pool.address, observedAt: new Date(evidence.observedAtMs).toISOString() });
      }
      return { changes, trackedPoolCount, untracked, maxTrackedPools: MAX_POOLS_PER_WATCH };
    });
  }

  #read(ownerId, watchId) {
    const nowMs = this.now().getTime();
    const cutoffMs = this.#cutoff(nowMs);
    const rows = this.db.prepare(`
      SELECT watch.policy_json AS policyJson,
        pool.pool_address AS poolAddress, pool.created_at_ms AS createdAtMs, pool.first_seen_ms AS firstSeenMs,
        pool.first_reserve_usd AS firstReserveUsd, pool.first_request_id AS firstRequestId,
        pool.last_refresh_attempt_ms AS lastRefreshAttemptMs,
        checkpt.checkpoint_days AS checkpointDays, checkpt.observed_at_ms AS observedAtMs,
        checkpt.reserve_usd AS reserveUsd, checkpt.request_id AS requestId
      FROM pool_watch_policies AS watch
      LEFT JOIN pool_watch_pools AS pool
        ON watch.owner_id = pool.owner_id AND watch.watch_id = pool.watch_id AND pool.first_seen_ms >= ?
      LEFT JOIN pool_watch_checkpoints AS checkpt
        ON pool.owner_id = checkpt.owner_id AND pool.watch_id = checkpt.watch_id AND pool.pool_address = checkpt.pool_address
      WHERE watch.owner_id = ? AND watch.watch_id = ? AND watch.last_discovered_ms >= ?
      ORDER BY pool.first_seen_ms, pool.pool_address, checkpt.checkpoint_days
    `).all(cutoffMs, ownerId, watchId, cutoffMs);
    if (!rows.length) throw missingWatch();
    const pools = new Map();
    for (const row of rows) {
      if (row.poolAddress === null) continue;
      if (!pools.has(row.poolAddress)) {
        const { poolAddress, createdAtMs, firstSeenMs, firstReserveUsd, firstRequestId, lastRefreshAttemptMs } = row;
        pools.set(poolAddress, { poolAddress, createdAtMs, firstSeenMs, firstReserveUsd, firstRequestId, lastRefreshAttemptMs, checkpoints: new Map() });
      }
      if (row.checkpointDays !== null) {
        const { checkpointDays, observedAtMs, reserveUsd, requestId } = row;
        pools.get(row.poolAddress).checkpoints.set(checkpointDays, { observedAtMs, reserveUsd, requestId });
      }
    }
    return { policy: JSON.parse(rows[0].policyJson), pools: [...pools.values()], nowMs, cutoffMs };
  }

  #due(ownerId, watchId) {
    const report = this.#read(ownerId, watchId);
    const eligible = [];
    for (const pool of report.pools) {
      for (const days of SURVIVAL_CHECKPOINT_DAYS) {
        const startMs = checkpointAt(pool.createdAtMs, days);
        const endMs = startMs + GRACE_MS;
        if (report.nowMs >= startMs && report.nowMs < endMs && !pool.checkpoints.has(days)) {
          const lastAttempt = pool.lastRefreshAttemptMs >= startMs ? pool.lastRefreshAttemptMs : 0;
          eligible.push({ poolAddress: pool.poolAddress, checkpointDays: days, startMs, endMs, lastAttempt });
        }
      }
    }
    return eligible.sort((a, b) => a.lastAttempt - b.lastAttempt || a.endMs - b.endMs || a.poolAddress.localeCompare(b.poolAddress));
  }

  #recordCheckpoints(ownerId, watchId, requested, observations, evidence) {
    const nowMs = this.now().getTime();
    const cutoffMs = this.#cutoff(nowMs);
    return this.#write(() => {
      this.#prune(ownerId, cutoffMs);
      const save = this.db.prepare(`
        INSERT INTO pool_watch_checkpoints (owner_id, watch_id, pool_address, checkpoint_days, observed_at_ms, reserve_usd, request_id)
        SELECT owner_id, watch_id, pool_address, ?, ?, ?, ? FROM pool_watch_pools
        WHERE owner_id = ? AND watch_id = ? AND pool_address = ?
        ON CONFLICT (owner_id, watch_id, pool_address, checkpoint_days) DO NOTHING
      `);
      const markAttempt = this.db.prepare(`
        UPDATE pool_watch_pools SET last_refresh_attempt_ms = MAX(COALESCE(last_refresh_attempt_ms, 0), ?)
        WHERE owner_id = ? AND watch_id = ? AND pool_address = ?
      `);
      const results = [];
      for (const due of requested) {
        const { poolAddress, checkpointDays, startMs, endMs } = due;
        const reserveUsd = observations.get(poolAddress);
        const observedAt = new Date(evidence.observedAtMs).toISOString();
        const reference = { poolAddress, checkpointDays };
        markAttempt.run(nowMs, ownerId, watchId, poolAddress);
        if (reserveUsd === undefined) {
          results.push({ ...reference, status: 'unavailable' });
          continue;
        }
        if (evidence.observedAtMs < startMs || evidence.observedAtMs >= endMs) {
          results.push({ ...reference, status: 'outside_checkpoint_window', observedAt });
          continue;
        }
        const run = save.run(checkpointDays, evidence.observedAtMs, reserveUsd, evidence.requestId ?? null, ownerId, watchId, poolAddress);
        results.push(run.changes ? { ...reference, status: 'recorded', observedAt, reserveUsd } : { ...reference, status: 'already_recorded' });
      }
      return results;
    });
  }
}
