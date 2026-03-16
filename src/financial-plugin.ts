import { BasePlugin, type PluginTool } from "@phantasy/agent/plugins";

import { handleFinancialRoute } from "./financial-routes";

export class FinancialPlugin extends BasePlugin {
  name = "financial";
  version = "0.1.0";
  description =
    "Financial analytics and revenue tracking for Phantasy businesses.";

  protected displayName = "Financial";
  protected category = "finance";
  protected tags = ["finance", "revenue", "analytics", "business"];
  protected permissions = ["internet"];
  protected workspace = "business" as const;
  protected extensionKind = "capability" as const;
  protected adminSurface = {
    tabId: "financial",
    label: "Financial",
    section: "business",
    workspace: "business",
    kind: "generic",
    keywords: ["finance", "revenue", "analytics", "business"],
  } as const;
  protected configSchema = {
    type: "object",
    properties: {
      enabled: { type: "boolean", default: true },
    },
  };

  getTools(): PluginTool[] {
    return [];
  }

  async handleCustomEndpoint(
    request: Request,
    path: string,
  ): Promise<Response | null> {
    return handleFinancialRoute(request, path);
  }
}

export default FinancialPlugin;
