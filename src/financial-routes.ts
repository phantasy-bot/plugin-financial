import type { Pool } from "pg";

import {
  createDatabase,
  createPluginAdminRouteContext,
  createPluginModuleLogger,
  getActiveAgentId,
} from "@phantasy/agent/plugin-runtime";

import { getFinancialService } from "./runtime/financial-service";

const log = createPluginModuleLogger("FinancialPluginRoutes");

type FinancialPeriod = "daily" | "weekly" | "monthly" | "all";
type FinancialGroupBy = "day" | "week" | "month";

function jsonResponse(body: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getAgentId(url: URL): string {
  return url.searchParams.get("agentId") || getActiveAgentId();
}

function getPeriod(url: URL): FinancialPeriod {
  return (url.searchParams.get("period") as FinancialPeriod) || "all";
}

function getGroupBy(url: URL): FinancialGroupBy {
  return (url.searchParams.get("groupBy") as FinancialGroupBy) || "day";
}

async function getPool(): Promise<Pool | null> {
  if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) {
    return null;
  }

  try {
    const database = await createDatabase("postgres");
    const poolAccessor = database as { getPool?: () => Pool };
    return typeof poolAccessor.getPool === "function"
      ? poolAccessor.getPool()
      : null;
  } catch {
    return null;
  }
}

export async function handleFinancialRoute(
  request: Request,
  path: string,
): Promise<Response | null> {
  const context = createPluginAdminRouteContext(
    request,
    path,
    "/admin/api/plugins/financial",
  );
  const { url } = context;
  const isSummary =
    context.path === "/admin/api/plugins/financial/summary" &&
    request.method === "GET";
  const isPnlBySource =
    context.path === "/admin/api/plugins/financial/pnl-by-source" &&
    request.method === "GET";
  const isSessions =
    context.path === "/admin/api/plugins/financial/sessions" &&
    request.method === "GET";
  const isTimeSeries =
    context.path === "/admin/api/plugins/financial/time-series" &&
    request.method === "GET";
  const isOfferingBreakdown =
    context.path === "/admin/api/plugins/financial/offering-breakdown" &&
    request.method === "GET";
  const isSync =
    context.path === "/admin/api/plugins/financial/sync" &&
    request.method === "POST";
  const isTrackX402 =
    context.path === "/admin/api/plugins/financial/x402/payment" &&
    request.method === "POST";
  const isTrackWalletTransfer =
    context.path === "/admin/api/plugins/financial/wallet/transfer" &&
    request.method === "POST";

  if (
    !isSummary &&
    !isPnlBySource &&
    !isSessions &&
    !isTimeSeries &&
    !isOfferingBreakdown &&
    !isSync &&
    !isTrackX402 &&
    !isTrackWalletTransfer
  ) {
    return null;
  }

  const agentId = getAgentId(url);
  const pool = await getPool();
  if (!pool) {
    return jsonResponse({ error: "Database pool not available" }, 500);
  }

  const financialService = getFinancialService(pool, agentId);

  try {
    if (isSummary) {
      return jsonResponse(await financialService.getSummary(getPeriod(url)));
    }

    if (isPnlBySource) {
      const sources = url.searchParams.get("sources")?.split(",").filter(Boolean);
      return jsonResponse({
        bySource: await financialService.getPnLBySource(sources),
      });
    }

    if (isSessions) {
      const limit = Number.parseInt(url.searchParams.get("limit") || "10", 10);
      return jsonResponse({
        sessions: await financialService.getSessionsHistory(limit),
      });
    }

    if (isTimeSeries) {
      return jsonResponse({
        timeSeries: await financialService.getRevenueTimeSeries(
          getPeriod(url),
          getGroupBy(url),
        ),
      });
    }

    if (isOfferingBreakdown) {
      return jsonResponse({
        offerings: await financialService.getOfferingBreakdown(getPeriod(url)),
      });
    }

    if (isSync) {
      return jsonResponse(await financialService.syncAllData());
    }

    if (isTrackX402) {
      const body = (await request.json()) as {
        paymentId?: string;
        amount?: number;
        currency?: string;
        agentId?: string;
        metadata?: Record<string, unknown>;
      };
      const resolvedAgentId = body.agentId || agentId;

      if (!body.paymentId || body.amount === undefined) {
        return jsonResponse(
          { error: "paymentId and amount are required" },
          400,
        );
      }

      await getFinancialService(pool, resolvedAgentId).trackX402Payment(
        body.paymentId,
        body.amount,
        body.currency || "USDC",
        body.metadata,
      );
      return jsonResponse({ success: true });
    }

    if (isTrackWalletTransfer) {
      const body = (await request.json()) as {
        fromAddress?: string;
        toAddress?: string;
        amount?: number;
        tokenSymbol?: string;
        txHash?: string;
        network?: string;
        agentId?: string;
        metadata?: Record<string, unknown>;
      };
      const resolvedAgentId = body.agentId || agentId;

      if (
        !body.fromAddress ||
        !body.toAddress ||
        body.amount === undefined ||
        !body.tokenSymbol
      ) {
        return jsonResponse(
          {
            error:
              "fromAddress, toAddress, amount, and tokenSymbol are required",
          },
          400,
        );
      }

      await getFinancialService(pool, resolvedAgentId).trackWalletTransfer(
        body.fromAddress,
        body.toAddress,
        body.amount,
        body.tokenSymbol,
        body.txHash,
        body.network,
        body.metadata,
      );
      return jsonResponse({ success: true });
    }
  } catch (error) {
    log.error("Financial plugin endpoint failed", {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse({ error: "Financial plugin request failed" }, 500);
  } 

  return null;
}
