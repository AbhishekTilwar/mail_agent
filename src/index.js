import { pathToFileURL } from "node:url";
import express from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.js";
import { createStore } from "./store.js";
import { Mailer } from "./mailer.js";
import { EmailScheduler } from "./scheduler.js";
import { createMcpServer } from "./mcpServer.js";
import {
  createMcpAuthMiddleware,
  getMcpPath,
  registerAuthRoutes,
} from "./auth.js";

export async function createApp(configOverrides = {}, dependencies = {}) {
  const config = loadConfig(configOverrides);
  const store = dependencies.store ?? (await createStore(config, dependencies));
  const mailer = dependencies.mailer ?? new Mailer(config, store, dependencies.transport);
  const scheduler = dependencies.scheduler ?? new EmailScheduler(config, store, mailer);

  await scheduler.init();

  const app = express();
  app.set("trust proxy", 1);
  app.use(
    cors({
      origin: true,
      exposedHeaders: ["Mcp-Session-Id"],
    })
  );
  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ extended: false }));

  const mcpPath = getMcpPath(config);

  app.use((req, res, next) => {
    if (
      req.path.startsWith("/mcp") ||
      req.path.startsWith("/.well-known") ||
      req.path.startsWith("/oauth") ||
      (req.method === "POST" && req.path === "/")
    ) {
      res.on("finish", () => {
        console.log(`[http] ${req.method} ${req.originalUrl} -> ${res.statusCode}`);
      });
    }
    next();
  });

  // Root info page
  app.get("/", async (_req, res) => {
    const schedules = await scheduler.listSchedules();
    const groups = await store.listGroups();
    res.json({
      service: "mailing-mcp",
      status: "running",
      storageBackend: store.backend,
      mailProvider: mailer.getProvider(),
      mailConfigured: mailer.isConfigured(),
      smtpConfigured: mailer.isConfigured(),
      mcpEndpoint: mcpPath,
      authMode: config.auth.oauthPassword
        ? "oauth2.1"
        : config.auth.mcpApiKey
        ? "bearer"
        : config.auth.mcpPathSecret
        ? "secret-path"
        : "none",
      counts: {
        groups: groups.length,
        activeSchedules: schedules.filter((s) => s.enabled && s.status !== "completed").length,
        totalSchedules: schedules.length,
      },
    });
  });

  // Render health check
  app.get("/health", async (_req, res) => {
    const schedules = await scheduler.listSchedules();
    res.json({
      status: "ok",
      storageBackend: store.backend,
      mailProvider: mailer.getProvider(),
      mailConfigured: mailer.isConfigured(),
      smtpConfigured: mailer.isConfigured(),
      activeSchedules: schedules.filter((s) => s.enabled && s.status !== "completed").length,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  // External cron tick endpoint (helpful for Render Free tier wakeups / one-off jobs)
  app.post("/cron/tick", async (req, res) => {
    if (config.auth.cronSecret) {
      const provided =
        req.headers["x-cron-secret"] ||
        req.headers.authorization?.replace(/^Bearer\s+/i, "") ||
        req.query.secret;
      if (provided !== config.auth.cronSecret) {
        return res.status(401).json({ error: "Unauthorized cron tick." });
      }
    }
    const triggered = await scheduler.tickDueSchedules();
    return res.json({ ok: true, triggered });
  });

  // Built-in OAuth 2.1 endpoints (when OAUTH_PASSWORD is set)
  registerAuthRoutes(app, config);

  // Streamable HTTP MCP endpoint
  const authMiddleware = createMcpAuthMiddleware(config);
  const handleMcpRequest = async (req, res) => {
    const server = createMcpServer({ config, store, mailer, scheduler });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(
        req,
        res,
        req.method === "POST" ? req.body : undefined
      );
    } catch (err) {
      console.error("[mcp] Request handling error:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  };

  app.all(mcpPath, authMiddleware, handleMcpRequest);
  if (!config.auth.mcpPathSecret) {
    app.post("/", authMiddleware, handleMcpRequest);
  }

  return { app, config, store, mailer, scheduler, mcpPath };
}

async function main() {
  const { app, config, store, scheduler, mcpPath } = await createApp();

  const httpServer = app.listen(config.port, config.host, () => {
    console.log(`[mailing-mcp] Listening on http://${config.host}:${config.port}`);
    console.log(`[mailing-mcp] MCP endpoint: ${config.publicUrl}${mcpPath}`);
    console.log(`[mailing-mcp] Storage backend: ${store.backend}`);
    console.log(
      `[mailing-mcp] Auth mode: ${
        config.auth.oauthPassword
          ? "OAuth 2.1 (OAUTH_PASSWORD)"
          : config.auth.mcpApiKey
          ? "Bearer API Key"
          : config.auth.mcpPathSecret
          ? "Secret Path"
          : "None (open)"
      }`
    );
  });

  const shutdown = () => {
    console.log("[mailing-mcp] Shutting down...");
    scheduler.shutdown();
    httpServer.close(() => process.exit(0));
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[mailing-mcp] Fatal startup error:", err);
    process.exit(1);
  });
}
