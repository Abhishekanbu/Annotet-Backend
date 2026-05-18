import { MCPClient } from "@mastra/mcp";

export class MastraMCPClient {
  public mcp: MCPClient;
  public tool_dict_detailed: Record<string, any> = {};
  public tool_dict_simple: Record<
    string,
    { tool_name: string; tool_description: string }
  > = {};

  // Health caching state
  private connectionHealthy: boolean = false;
  private lastHealthCheck: number = 0;
  private healthCheckPromise: Promise<boolean> | null = null;
  private readonly HEALTH_CHECK_INTERVAL_MS = 30000; // 30 seconds

  constructor() {
    console.log("=> Connecting to MCP Server...,",process.env.MCP_SERVER_URL)
    this.mcp = this.create();
  }

  public create(): MCPClient {
    const mcp = new MCPClient({
      servers: {
        demo: {
          url: new URL(process.env.MCP_SERVER_URL as string),
          timeout: 1800000, // 30 minutes
          requestInit: {
            headers: {
              'Authorization': `Bearer ${process.env.MCP_SERVER_CLIENT_TOKEN}`, // Add your API key here
            },
          }
        },
      },
    });

    //await client.initializeTools();
    return mcp;
  }

  public async initializeTools(): Promise<void> {
    try {
      const toolsObj = await this.mcp.getToolsets();
      const toolsObjRecord = toolsObj["demo"] as Record<string, any>;

      for (const key in toolsObjRecord) {
        if (Object.prototype.hasOwnProperty.call(toolsObjRecord, key)) {
          const singleTool = toolsObjRecord[key];
          this.tool_dict_detailed[key] = singleTool;
          this.tool_dict_simple[key] = {
            tool_name: key,
            tool_description: singleTool.description as string,
          };
        }
      }
      console.log("=> Tools initialized successfully.");
      console.log(
        `=> Tools available: ${JSON.stringify(this.tool_dict_simple)}`,
      );
    } catch (error) {
      console.error("Error initializing tools:", error);
      throw new Error("Failed to initialize tools.");
    }
  }

  public async checkConnection(): Promise<boolean> {
    const now = Date.now();

    // Fast path: Return cached health status if within TTL
    if (this.connectionHealthy && (now - this.lastHealthCheck) < this.HEALTH_CHECK_INTERVAL_MS) {
      return true;
    }

    // Deduplicate concurrent health checks - reuse in-flight promise
    if (this.healthCheckPromise) {
      return this.healthCheckPromise;
    }

    // Perform actual health check
    this.healthCheckPromise = this._performHealthCheck()
      .finally(() => {
        this.healthCheckPromise = null;
      });

    return this.healthCheckPromise;
  }

  private async _performHealthCheck(): Promise<boolean> {
    try {
      await this.mcp.getToolsets();
      console.log("MCP connection verified.");
      this.connectionHealthy = true;
      this.lastHealthCheck = Date.now();
      return true;
    } catch (error) {
      console.warn("MCP connection check failed. Attempting to reconnect.");
      this.connectionHealthy = false;

      // disconnect first
      try {
        this.mcp.disconnect();
      } catch (disconnectError) {
        console.error("already disconnected:", disconnectError);
      }

      try {
        this.mcp = new MCPClient({
          servers: {
            demo: {
              url: new URL(process.env.MCP_SERVER_URL as string),
              timeout: 1800000, // 30 minutes
              requestInit: {
                headers: {
                  'Authorization': `Bearer ${process.env.MCP_SERVER_CLIENT_TOKEN}`, // Add auth token for reconnection
                },
              }
            },
          },
        });
        await this.initializeTools();
        await this.mcp.getToolsets(); // check again
        console.log("MCP reconnected successfully.");
        this.connectionHealthy = true;
        this.lastHealthCheck = Date.now();
        return true;
      } catch (reconnectError) {
        console.error("MCP reconnection failed:", reconnectError);
        this.connectionHealthy = false;
        return false;
      }
    }
  }

  public async getClient(): Promise<MCPClient> {
    if (await this.checkConnection()) {
      return this.mcp;
    }
    throw new Error("=> MCP Client is not connected to the server");
  }
}
