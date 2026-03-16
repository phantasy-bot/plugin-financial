/**
 * @module FinancialService
 *
 * Unified financial service for CLI and CMS data sync.
 * Aggregates revenue from all sources (Kalshi, Polymarket, ACP, x402, Wallet).
 * Provides consistent API for both CLI (direct imports) and Admin UI (API endpoints).
 *
 * Data sources:
 * - Kalshi: Prediction market PnL, positions
 * - Polymarket: Prediction market PnL, positions
 * - ACP: Job completion revenue
 * - x402: Payment gateway revenue
 * - Wallet: Transfer tracking
 */

import { Pool } from "pg";
import { createPluginModuleLogger } from "@phantasy/agent/plugin-runtime";
import { walletServiceFactory } from "@phantasy/plugin-wallet";
import {
  getRevenueTracker,
  type PersistedRevenueTracker,
  type FinancialSession,
} from "./persisted-revenue-tracker";
import { KalshiService } from "@phantasy/plugin-kalshi";
import { getPolymarketService } from "@phantasy/plugin-polymarket";

const log = createPluginModuleLogger("FinancialService");

export interface RevenueSourceSummary {
  source: "kalshi" | "polymarket" | "acp" | "x402" | "wallet";
  totalRevenue: number;
  totalPnl: number;
  eventsCount: number;
  breakdown: Record<string, number>;
}

export interface FinancialSummary {
  agentId: string;
  period: "daily" | "weekly" | "monthly" | "all";
  totalRevenue: number;
  totalPnl: number;
  netProfit: number;
  eventsCount: number;
  bySource: Record<string, RevenueSourceSummary>;
  sessions: FinancialSession[];
}

export interface WalletSummary {
  totalValueUsd: number;
  network: string;
  address: string;
  tokens: Array<{
    symbol: string;
    balance: number;
    valueUsd: number;
  }>;
}

export class FinancialService {
  private pool: Pool;
  private agentId: string;
  private revenueTracker: PersistedRevenueTracker;

  constructor(pool: Pool, agentId: string) {
    this.pool = pool;
    this.agentId = agentId;
    this.revenueTracker = getRevenueTracker(pool, agentId);
  }

  /**
   * Get comprehensive financial summary across all sources
   */
  async getSummary(period: "daily" | "weekly" | "monthly" | "all" = "all"): Promise<FinancialSummary> {
    const metrics = await this.revenueTracker.getMetrics(period);
    const sessions = await this.revenueTracker.getSessions(10);

    const bySource: Record<string, RevenueSourceSummary> = {};
    for (const [source, data] of Object.entries(metrics.bySource)) {
      bySource[source] = {
        source: source as RevenueSourceSummary["source"],
        totalRevenue: data.revenue,
        totalPnl: data.pnl,
        eventsCount: data.count,
        breakdown: {},
      };
    }

    return {
      agentId: this.agentId,
      period,
      totalRevenue: metrics.totalRevenue,
      totalPnl: metrics.totalPnl,
      netProfit: metrics.totalRevenue + metrics.totalPnl,
      eventsCount: metrics.eventsCount,
      bySource,
      sessions,
    };
  }

  /**
   * Get PnL breakdown by source
   */
  async getPnLBySource(sources?: string[]): Promise<Record<string, { revenue: number; pnl: number; count: number }>> {
    const metrics = await this.revenueTracker.getMetrics("all");
    
    if (sources && sources.length > 0) {
      const filtered: Record<string, { revenue: number; pnl: number; count: number }> = {};
      for (const source of sources) {
        if (metrics.bySource[source]) {
          filtered[source] = metrics.bySource[source];
        }
      }
      return filtered;
    }
    
    return metrics.bySource;
  }

  /**
   * Get session history
   */
  async getSessionsHistory(limit = 10): Promise<FinancialSession[]> {
    return this.revenueTracker.getSessions(limit);
  }

  /**
   * Get current wallet balance
   */
  async getWalletSummary(agentAddress?: string): Promise<WalletSummary | null> {
    try {
      const walletService = walletServiceFactory(process.env as never);
      const address = agentAddress || await this.getAgentWalletAddress();
      
      if (!address) {
        return null;
      }

      const balances = await walletService.getBalances(address);
      const totalValueUsd = balances.reduce((sum, b) => sum + (b.valueUsd || 0), 0);
      const network = balances[0]?.tokenAddress ? "base" : "unknown";

      return {
        totalValueUsd,
        network,
        address,
        tokens: balances.map((b) => ({
          symbol: b.symbol,
          balance: parseFloat(b.balance || "0"),
          valueUsd: b.valueUsd || 0,
        })),
      };
    } catch (error) {
      log.error("Failed to get wallet summary", error);
      return null;
    }
  }

  /**
   * Sync Kalshi data to revenue tracker
   */
  async syncKalshiData(): Promise<number> {
    try {
      const apiKey = process.env.KALSHI_API_KEY;
      const privateKeyPem = process.env.KALSHI_PRIVATE_KEY_PEM;
      
      if (!apiKey || !privateKeyPem) {
        log.info("Kalshi credentials not configured, skipping sync");
        return 0;
      }

      const kalshiService = new KalshiService({
        apiKey,
        privateKeyPem,
        environment: (process.env.KALSHI_ENVIRONMENT as "production" | "demo") || "production",
      });
      
      await kalshiService.initialize();
      const positions = await kalshiService.getPositions({});
      let synced = 0;

      for (const position of positions) {
        if (position.realized_pnl !== undefined && position.realized_pnl !== 0) {
          await this.revenueTracker.trackRevenueEvent({
            agentId: this.agentId,
            source: "kalshi",
            eventType: "pnl",
            amount: position.realized_pnl / 100, // Convert cents to dollars
            currency: "USD",
            metadata: {
              ticker: position.ticker,
              totalTraded: position.total_traded,
              feesPaid: position.fees_paid,
            },
          });
          synced++;
        }
      }

      log.info(`Synced ${synced} Kalshi positions to revenue tracker`);
      return synced;
    } catch (error) {
      log.error("Failed to sync Kalshi data", error);
      return 0;
    }
  }

  /**
   * Sync Polymarket data to revenue tracker
   */
  async syncPolymarketData(): Promise<number> {
    try {
      const walletAddress = await this.getAgentWalletAddress();
      
      if (!walletAddress) {
        log.warn("No wallet address configured for Polymarket sync");
        return 0;
      }

      const polymarketService = getPolymarketService({
        apiKey: process.env.POLYMARKET_API_KEY,
      });

      const portfolio = await polymarketService.getPortfolio(walletAddress);
      let synced = 0;

      for (const position of portfolio.positions) {
        if (position.realizedPnl !== 0) {
          await this.revenueTracker.trackRevenueEvent({
            agentId: this.agentId,
            source: "polymarket",
            eventType: "pnl",
            amount: position.realizedPnl,
            currency: "USDC",
            metadata: {
              tokenId: position.tokenId,
              marketId: position.marketId,
              outcome: position.outcome,
              unrealizedPnl: position.unrealizedPnl,
            },
          });
          synced++;
        }
      }

      log.info(`Synced ${synced} Polymarket positions to revenue tracker`);
      return synced;
    } catch (error) {
      log.error("Failed to sync Polymarket data", error);
      return 0;
    }
  }

  /**
   * Sync all external data sources
   */
  async syncAllData(): Promise<{ kalshi: number; polymarket: number; total: number }> {
    const [kalshi, polymarket] = await Promise.all([
      this.syncKalshiData(),
      this.syncPolymarketData(),
    ]);

    return {
      kalshi,
      polymarket,
      total: kalshi + polymarket,
    };
  }

  /**
   * Track x402 payment as revenue
   */
  async trackX402Payment(
    paymentId: string,
    amount: number,
    currency: string = "USDC",
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.revenueTracker.trackRevenueEvent({
      agentId: this.agentId,
      source: "x402",
      eventType: "payment",
      amount,
      currency,
      metadata: {
        paymentId,
        ...metadata,
      },
    });
  }

  /**
   * Track wallet transfer as financial event
   */
  async trackWalletTransfer(
    fromAddress: string,
    toAddress: string,
    amount: number,
    tokenSymbol: string,
    txHash?: string,
    network?: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.revenueTracker.trackRevenueEvent({
      agentId: this.agentId,
      source: "wallet",
      eventType: "transfer",
      amount,
      currency: tokenSymbol,
      metadata: {
        fromAddress,
        toAddress,
        txHash,
        network,
        ...metadata,
      },
    });

    const client = await this.pool.connect();
    try {
      await client.query(
        `
        INSERT INTO wallet_transfers (
          agent_id, from_address, to_address, amount, 
          token_symbol, tx_hash, network, timestamp, metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8)
        `,
        [this.agentId, fromAddress, toAddress, amount, tokenSymbol, txHash, network, JSON.stringify(metadata || {})],
      );
    } finally {
      client.release();
    }
  }

  /**
   * Get revenue time series data for charts
   */
  async getRevenueTimeSeries(
    period: "daily" | "weekly" | "monthly" | "all" = "all",
    groupBy: "day" | "week" | "month" = "day",
  ): Promise<Array<{ date: string; revenue: number; pnl: number }>> {
    const client = await this.pool.connect();
    try {
      const timeFilter = this.getTimeFilter(period);
      const groupByClause = this.getGroupByClause(groupBy);

      const result = await client.query(
        `
        SELECT 
          ${groupByClause} as date,
          COALESCE(SUM(CASE 
            WHEN source IN ('kalshi', 'polymarket') THEN amount
            WHEN event_type IN ('fee', 'payment', 'transfer') THEN amount
            ELSE 0
          END), 0) as revenue,
          COALESCE(SUM(CASE WHEN event_type = 'pnl' THEN amount ELSE 0 END), 0) as pnl
        FROM revenue_events
        WHERE agent_id = $1 ${timeFilter}
        GROUP BY ${groupByClause}
        ORDER BY date ASC
        `,
        [this.agentId],
      );

      return result.rows.map((row) => ({
        date: row.date,
        revenue: parseFloat(row.revenue),
        pnl: parseFloat(row.pnl),
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Get offer/offering breakdown (ACP)
   */
  async getOfferingBreakdown(period: "daily" | "weekly" | "monthly" | "all" = "all"): Promise<Record<string, { revenue: number; jobs: number; avgFee: number }>> {
    const metrics = await this.revenueTracker.getMetrics(period);
    
    const breakdown: Record<string, { revenue: number; jobs: number; avgFee: number }> = {};
    for (const [offeringId, data] of Object.entries(metrics.byOffering)) {
      breakdown[offeringId] = {
        revenue: data.revenue,
        jobs: data.jobs,
        avgFee: data.jobs > 0 ? data.revenue / data.jobs : 0,
      };
    }
    
    return breakdown;
  }

  /**
   * End current financial session (agent shutdown)
   */
  async endSession(): Promise<void> {
    await this.revenueTracker.endSession();
  }

  /**
   * Get current active session
   */
  async getActiveSession(): Promise<FinancialSession | null> {
    return this.revenueTracker.getActiveSession();
  }

  private async getAgentWalletAddress(): Promise<string | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `
        SELECT config->'wallet'->>'address' as address
        FROM agent_configs
        WHERE agent_id = $1
        `,
        [this.agentId],
      );

      if (result.rows.length > 0) {
        return result.rows[0].address;
      }
      return null;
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

  private getGroupByClause(groupBy: string): string {
    switch (groupBy) {
      case "day":
        return "DATE_TRUNC('day', timestamp)::date";
      case "week":
        return "DATE_TRUNC('week', timestamp)::date";
      case "month":
        return "DATE_TRUNC('month', timestamp)::date";
      default:
        return "DATE_TRUNC('day', timestamp)::date";
    }
  }
}

const financialServiceInstances = new WeakMap<Pool, Map<string, FinancialService>>();

export function getFinancialService(pool: Pool, agentId: string): FinancialService {
  let poolServices = financialServiceInstances.get(pool);
  if (!poolServices) {
    poolServices = new Map<string, FinancialService>();
    financialServiceInstances.set(pool, poolServices);
  }

  let service = poolServices.get(agentId);
  if (!service) {
    service = new FinancialService(pool, agentId);
    poolServices.set(agentId, service);
  }

  return service;
}
