/**
 * @module PersistedRevenueTracker
 *
 * Database-backed revenue tracker that replaces the in-memory AGDPTracker.
 * Persists all revenue events to PostgreSQL with automatic session tracking.
 * 
 * Data flow:
 * 1. trackRevenueEvent() -> INSERT into revenue_events
 * 2. Database trigger -> Automatically updates financial_sessions
 * 3. getAGDPSummary() -> Queries revenue_events with aggregations
 */

import { Pool } from "pg";
import { createPluginModuleLogger } from "@phantasy/agent/plugin-runtime";

const log = createPluginModuleLogger("PersistedRevenueTracker");

export interface RevenueEvent {
  agentId: string;
  source: "kalshi" | "polymarket" | "acp" | "x402" | "wallet" | "other";
  eventType: "pnl" | "fee" | "payment" | "transfer" | "refund";
  amount: number;
  currency?: string;
  timestamp?: Date;
  metadata?: Record<string, unknown>;
}

export interface AGDPSummary {
  period: "daily" | "weekly" | "monthly" | "all";
  totalRevenue: number;
  totalPnl: number;
  eventsCount: number;
  bySource: Record<string, { revenue: number; pnl: number; count: number }>;
  byOffering: Record<string, { revenue: number; jobs: number }>;
}

export interface FinancialSession {
  id: number;
  agentId: string;
  sessionStart: Date;
  sessionEnd: Date | null;
  totalRevenue: number;
  totalPnl: number;
  eventsCount: number;
  sourceBreakdown: Record<string, number>;
  metadata: Record<string, unknown>;
}

export interface RevenueMetrics {
  agentId: string;
  period: "daily" | "weekly" | "monthly" | "all";
  totalRevenue: number;
  totalPnl: number;
  eventsCount: number;
  averageFee: number;
  bySource: Record<string, {
    revenue: number;
    pnl: number;
    count: number;
  }>;
  byOffering: Record<string, {
    revenue: number;
    jobs: number;
  }>;
}

export class PersistedRevenueTracker {
  private pool: Pool;
  private agentId: string;

  constructor(pool: Pool, agentId: string) {
    this.pool = pool;
    this.agentId = agentId;
  }

  async initialize(): Promise<void> {
    try {
      await this.verifySchema();
      log.info("PersistedRevenueTracker initialized", { agentId: this.agentId });
    } catch (error) {
      log.error("Failed to initialize PersistedRevenueTracker", error);
      throw error;
    }
  }

  private async verifySchema(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT 1 FROM revenue_events LIMIT 1");
      await client.query("SELECT 1 FROM financial_sessions LIMIT 1");
    } finally {
      client.release();
    }
  }

  async trackRevenueEvent(event: RevenueEvent): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(
        `INSERT INTO revenue_events (agent_id, source, event_type, amount, currency, timestamp, metadata)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6, NOW()), $7)`,
        [
          event.agentId,
          event.source,
          event.eventType,
          event.amount,
          event.currency || "USD",
          event.timestamp || new Date(),
          JSON.stringify(event.metadata || {}),
        ],
      );

      log.info(`Tracked revenue event: ${event.source}/${event.eventType}`, {
        agentId: event.agentId,
        amount: event.amount,
        eventId: `${event.source}-${event.eventType}`,
      });
    } catch (error) {
      log.error("Failed to track revenue event", error);
      throw error;
    } finally {
      client.release();
    }
  }

  async trackJobCompletion(
    jobId: string,
    offeringId: string,
    fee: number,
    token: string = "USDC",
  ): Promise<void> {
    await this.trackRevenueEvent({
      agentId: this.agentId,
      source: "acp",
      eventType: "fee",
      amount: fee,
      currency: token,
      metadata: {
        jobId,
        offeringId,
        timestamp: Date.now(),
      },
    });
  }

  async getRevenueEvents(
    options: {
      source?: string;
      eventType?: string;
      startDate?: Date;
      endDate?: Date;
      limit?: number;
    } = {},
  ): Promise<RevenueEvent[]> {
    const { source, eventType, startDate, endDate, limit = 100 } = options;

    let query = `
      SELECT 
        agent_id as "agentId",
        source,
        event_type as "eventType",
        amount,
        currency,
        timestamp,
        metadata
      FROM revenue_events
      WHERE agent_id = $1
    `;
    const params: unknown[] = [this.agentId];
    let paramIndex = 2;

    if (source) {
      query += ` AND source = $${paramIndex}`;
      params.push(source);
      paramIndex++;
    }

    if (eventType) {
      query += ` AND event_type = $${paramIndex}`;
      params.push(eventType);
      paramIndex++;
    }

    if (startDate) {
      query += ` AND timestamp >= $${paramIndex}`;
      params.push(startDate);
      paramIndex++;
    }

    if (endDate) {
      query += ` AND timestamp <= $${paramIndex}`;
      params.push(endDate);
      paramIndex++;
    }

    query += ` ORDER BY timestamp DESC LIMIT $${paramIndex}`;
    params.push(limit);

    const client = await this.pool.connect();
    try {
      const result = await client.query(query, params);
      return result.rows.map((row) => ({
        ...row,
        metadata: typeof row.metadata === "string" 
          ? JSON.parse(row.metadata) 
          : row.metadata,
      }));
    } finally {
      client.release();
    }
  }

  async calculateAGDP(period: "daily" | "weekly" | "monthly" | "all" = "all"): Promise<AGDPSummary> {
    const client = await this.pool.connect();
    try {
      const timeFilter = this.getTimeFilter(period);

      const result = await client.query(
        `
        SELECT 
          source,
          event_type,
          SUM(CASE 
            WHEN event_type = 'pnl' AND amount > 0 THEN amount
            WHEN event_type IN ('fee', 'payment', 'transfer') THEN amount
            ELSE 0
          END) as total_revenue,
          SUM(CASE WHEN event_type = 'pnl' THEN amount ELSE 0 END) as total_pnl,
          COUNT(*) as count
        FROM revenue_events
        WHERE agent_id = $1 ${timeFilter}
        GROUP BY source, event_type
        ORDER BY total_revenue DESC
        `,
        [this.agentId],
      );

      const bySource: Record<string, { revenue: number; pnl: number; count: number }> = {};
      let totalRevenue = 0;
      let totalPnl = 0;
      let eventsCount = 0;

      for (const row of result.rows) {
        const source = row.source;
        if (!bySource[source]) {
          bySource[source] = { revenue: 0, pnl: 0, count: 0 };
        }

        bySource[source].revenue += parseFloat(row.total_revenue) || 0;
        bySource[source].pnl += parseFloat(row.total_pnl) || 0;
        bySource[source].count += parseInt(row.count) || 0;

        totalRevenue += parseFloat(row.total_revenue) || 0;
        totalPnl += parseFloat(row.total_pnl) || 0;
        eventsCount += parseInt(row.count) || 0;
      }

      return {
        period,
        totalRevenue,
        totalPnl,
        eventsCount,
        bySource,
        byOffering: {},
      };
    } finally {
      client.release();
    }
  }

  async getMetrics(period: "daily" | "weekly" | "monthly" | "all" = "all"): Promise<RevenueMetrics> {
    const agdpSummary = await this.calculateAGDP(period);
    const byOffering: Record<string, { revenue: number; jobs: number }> = {};

    const client = await this.pool.connect();
    try {
      const timeFilter = this.getTimeFilter(period);

      const offeringResult = await client.query(
        `
        SELECT 
          metadata->>'offeringId' as offering_id,
          SUM(CASE WHEN event_type = 'fee' THEN amount ELSE 0 END) as revenue,
          COUNT(*) as jobs
        FROM revenue_events
        WHERE agent_id = $1 
          AND event_type = 'fee'
          AND source = 'acp'
          ${timeFilter}
        GROUP BY metadata->>'offeringId'
        `,
        [this.agentId],
      );

      for (const row of offeringResult.rows) {
        if (row.offering_id) {
          byOffering[row.offering_id] = {
            revenue: parseFloat(row.revenue) || 0,
            jobs: parseInt(row.jobs) || 0,
          };
        }
      }
    } finally {
      client.release();
    }

    return {
      agentId: this.agentId,
      period,
      totalRevenue: agdpSummary.totalRevenue,
      totalPnl: agdpSummary.totalPnl,
      eventsCount: agdpSummary.eventsCount,
      averageFee: agdpSummary.eventsCount > 0 
        ? agdpSummary.totalRevenue / agdpSummary.eventsCount 
        : 0,
      bySource: agdpSummary.bySource,
      byOffering,
    };
  }

  async getSessions(limit = 10): Promise<FinancialSession[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `
        SELECT 
          id,
          agent_id as "agentId",
          session_start as "sessionStart",
          session_end as "sessionEnd",
          total_revenue as "totalRevenue",
          total_pnl as "totalPnl",
          events_count as "eventsCount",
          source_breakdown as "sourceBreakdown",
          metadata
        FROM financial_sessions
        WHERE agent_id = $1
        ORDER BY session_start DESC
        LIMIT $2
        `,
        [this.agentId, limit],
      );

      return result.rows.map((row) => ({
        ...row,
        sourceBreakdown: typeof row.sourceBreakdown === "string" 
          ? JSON.parse(row.sourceBreakdown) 
          : row.sourceBreakdown,
        metadata: typeof row.metadata === "string" 
          ? JSON.parse(row.metadata) 
          : row.metadata,
      }));
    } finally {
      client.release();
    }
  }

  async endSession(): Promise<void> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `
        UPDATE financial_sessions
        SET session_end = NOW(), updated_at = NOW()
        WHERE agent_id = $1 AND session_end IS NULL
        RETURNING id
        `,
        [this.agentId],
      );

      if (result.rowCount === 0) {
        log.warn("No active session found for agent", { agentId: this.agentId });
      } else {
        log.info("Session ended", { agentId: this.agentId, sessionId: result.rows[0].id });
      }
    } finally {
      client.release();
    }
  }

  async getActiveSession(): Promise<FinancialSession | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `
        SELECT 
          id,
          agent_id as "agentId",
          session_start as "sessionStart",
          session_end as "sessionEnd",
          total_revenue as "totalRevenue",
          total_pnl as "totalPnl",
          events_count as "eventsCount",
          source_breakdown as "sourceBreakdown",
          metadata
        FROM financial_sessions
        WHERE agent_id = $1 AND session_end IS NULL
        `,
        [this.agentId],
      );

      if (result.rows.length === 0) {
        return null;
      }

      const row = result.rows[0];
      return {
        ...row,
        sourceBreakdown: typeof row.sourceBreakdown === "string"
          ? JSON.parse(row.sourceBreakdown)
          : row.sourceBreakdown,
        metadata: typeof row.metadata === "string"
          ? JSON.parse(row.metadata)
          : row.metadata,
      };
    } finally {
      client.release();
    }
  }

  async ensureActiveSession(): Promise<FinancialSession> {
    const activeSession = await this.getActiveSession();
    if (activeSession) {
      return activeSession;
    }

    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `
        INSERT INTO financial_sessions (agent_id, session_start)
        VALUES ($1, NOW())
        RETURNING id, agent_id as "agentId", session_start as "sessionStart"
        `,
        [this.agentId],
      );

      log.info("New financial session started", { agentId: this.agentId });
      return {
        id: parseInt(result.rows[0].id),
        agentId: result.rows[0].agentId,
        sessionStart: result.rows[0].sessionStart,
        sessionEnd: null,
        totalRevenue: 0,
        totalPnl: 0,
        eventsCount: 0,
        sourceBreakdown: {},
        metadata: {},
      };
    } finally {
      client.release();
    }
  }

  private getTimeFilter(period: string): string {
    switch (period) {
      case "daily":
        return "AND timestamp >= NOW() - INTERVAL '1 day'";
      case "weekly":
        return "AND timestamp >= NOW() - INTERVAL '7 days'";
      case "monthly":
        return "AND timestamp >= NOW() - INTERVAL '30 days'";
      default:
        return "";
    }
  }
}

const trackerInstances = new WeakMap<Pool, Map<string, PersistedRevenueTracker>>();

export function getRevenueTracker(pool: Pool, agentId: string): PersistedRevenueTracker {
  let poolTrackers = trackerInstances.get(pool);
  if (!poolTrackers) {
    poolTrackers = new Map<string, PersistedRevenueTracker>();
    trackerInstances.set(pool, poolTrackers);
  }

  let tracker = poolTrackers.get(agentId);
  if (!tracker) {
    tracker = new PersistedRevenueTracker(pool, agentId);
    poolTrackers.set(agentId, tracker);
  }

  return tracker;
}

export async function initializeRevenueTracker(pool: Pool, agentId: string): Promise<void> {
  const tracker = getRevenueTracker(pool, agentId);
  await tracker.initialize();
  await tracker.ensureActiveSession();
}
