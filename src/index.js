import { pathToFileURL } from "node:url";
import express from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.js";
import { createStore } from "./store.js";
import { Mailer } from "./mailer.js";
import { EmailScheduler } from "./scheduler.js";
import { EmailContentGenerator } from "./llm.js";
import { StrategyRunner } from "./strategyRunner.js";
import { createMcpServer } from "./mcpServer.js";
import { JarvisService, registerJarvisRoutes } from "./jarvis.js";
import {
  createMcpAuthMiddleware,
  getMcpPath,
  registerAuthRoutes,
} from "./auth.js";

function extractReplyEmailsFromWebhook(body) {
  const results = [];
  if (!body || typeof body !== "object") return results;

  // Brevo inbound parsing format: { items: [{ From: { Address }, Subject, RawTextBody }] }
  if (Array.isArray(body.items)) {
    for (const item of body.items) {
      const address = item?.From?.Address ?? item?.from?.address ?? item?.Sender?.Address;
      if (address) {
        results.push({
          email: address,
          subject: item?.Subject ?? "",
          snippet: item?.RawTextBody ?? item?.ExtractedMarkdownMessage ?? "",
        });
      }
    }
  }

  // Simple JSON format: { email, subject, snippet } or { emails: [...] }
  if (body.email) {
    results.push({
      email: body.email,
      subject: body.subject ?? "",
      snippet: body.snippet ?? body.text ?? "",
    });
  }
  if (Array.isArray(body.emails)) {
    for (const email of body.emails) {
      results.push({
        email: typeof email === "string" ? email : email?.email,
        subject: typeof email === "object" ? email?.subject ?? "" : "",
        snippet: typeof email === "object" ? email?.snippet ?? "" : "",
      });
    }
  }

  return results.filter((r) => Boolean(r.email));
}

export async function createApp(configOverrides = {}, dependencies = {}) {
  const config = loadConfig(configOverrides);
  const store = dependencies.store ?? (await createStore(config, dependencies));
  const mailer =
    dependencies.mailer ??
    new Mailer(config, store, dependencies.transport, dependencies.fetch);
  const generator =
    dependencies.generator ?? new EmailContentGenerator(config, dependencies.fetch);
  const scheduler = dependencies.scheduler ?? new EmailScheduler(config, store, mailer);
  const strategyRunner =
    dependencies.strategyRunner ?? new StrategyRunner(config, store, mailer, generator);
  // Jarvis assistant extension — same app/store/LLM/cron tick, no separate backend.
  const jarvis = dependencies.jarvis ?? new JarvisService({ config, store, generator });

  await scheduler.init();
  if (dependencies.startBackground !== false) {
    strategyRunner.start();
  }

  let keepAliveTimer = null;
  if (dependencies.startBackground !== false && config.keepAlive.intervalMinutes > 0) {
    const intervalMs = config.keepAlive.intervalMinutes * 60_000;
    keepAliveTimer = setInterval(async () => {
      try {
        await fetch(`${config.publicUrl}/health`, {
          signal: AbortSignal.timeout(10000),
        });
      } catch (err) {
        console.warn("[keep-alive] Self-ping failed:", err.message);
      }
    }, intervalMs);
    keepAliveTimer.unref?.();
  }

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
    const strategies = await store.listStrategies();
    const activeEnrollments = await store.listEnrollments({ status: "active" });
    res.json({
      service: "mailing-mcp",
      status: "running",
      storageBackend: store.backend,
      mailProvider: mailer.getProvider(),
      mailConfigured: mailer.isConfigured(),
      smtpConfigured: mailer.isConfigured(),
      llmConfigured: generator.isConfigured(),
      llmProvider: config.llm.provider,
      keepAliveMinutes: config.keepAlive.intervalMinutes,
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
        strategies: strategies.length,
        activeEnrollments: activeEnrollments.length,
        activeSchedules: schedules.filter((s) => s.enabled && s.status !== "completed").length,
        totalSchedules: schedules.length,
      },
    });
  });

  // Render health check & keep-alive target
  app.get("/health", async (_req, res) => {
    const schedules = await scheduler.listSchedules();
    const activeEnrollments = await store.listEnrollments({ status: "active" });
    res.json({
      status: "ok",
      storageBackend: store.backend,
      mailProvider: mailer.getProvider(),
      mailConfigured: mailer.isConfigured(),
      smtpConfigured: mailer.isConfigured(),
      llmConfigured: generator.isConfigured(),
      activeEnrollments: activeEnrollments.length,
      activeSchedules: schedules.filter((s) => s.enabled && s.status !== "completed").length,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  // Cron tick endpoint (processes due schedules + due strategy follow-ups + reply checks)
  const cronTickHandler = async (req, res) => {
    if (config.auth.cronSecret) {
      const provided =
        req.headers["x-cron-secret"] ||
        req.headers.authorization?.replace(/^Bearer\s+/i, "") ||
        req.query.secret;
      if (provided !== config.auth.cronSecret) {
        return res.status(401).json({ error: "Unauthorized cron tick." });
      }
    }
    const triggeredSchedules = await scheduler.tickDueSchedules();
    const strategyResult = await strategyRunner.processDueEnrollments({
      forceReplyCheck: true,
    });
    const jarvisRemindersFired = await jarvis.tickReminders();
    return res.json({
      ok: true,
      triggeredSchedules,
      strategyResult,
      jarvisRemindersFired: jarvisRemindersFired.length,
    });
  };
  app.post("/cron/tick", cronTickHandler);
  app.get("/cron/tick", cronTickHandler);

  // Inbound reply webhook (supports Brevo inbound parsing or simple { email, snippet })
  app.post("/webhooks/reply", async (req, res) => {
    const secret = config.auth.cronSecret || config.mail.webhookSecret;
    if (secret) {
      const provided =
        req.headers["x-webhook-secret"] ||
        req.headers.authorization?.replace(/^Bearer\s+/i, "") ||
        req.query.secret;
      if (provided !== secret) {
        return res.status(401).json({ error: "Unauthorized reply webhook." });
      }
    }

    const items = extractReplyEmailsFromWebhook(req.body);
    if (items.length === 0) {
      return res.status(400).json({ error: "No reply email address found in payload." });
    }

    const updated = [];
    for (const item of items) {
      try {
        const result = await store.markContactReplied(item.email, {
          replied: true,
          subject: item.subject,
          snippet: item.snippet,
          source: "webhook",
        });
        updated.push({
          email: item.email,
          stoppedEnrollments: result.stoppedEnrollments,
        });
      } catch (err) {
        updated.push({ email: item.email, error: err.message });
      }
    }

    return res.json({ ok: true, processed: updated.length, updated });
  });

  // Jarvis assistant API (/api/assistant/chat, /api/tasks, /api/reminders, ...) + /jarvis aliases
  registerJarvisRoutes(app, { config, jarvis });

  // Built-in OAuth 2.1 endpoints (when OAUTH_PASSWORD is set)
  registerAuthRoutes(app, config);

  // Streamable HTTP MCP endpoint
  const authMiddleware = createMcpAuthMiddleware(config);
  const handleMcpRequest = async (req, res) => {
    const server = createMcpServer({
      config,
      store,
      mailer,
      scheduler,
      strategyRunner,
    });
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

  const stopAll = () => {
    scheduler.shutdown();
    strategyRunner.stop();
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  };

  return {
    app,
    config,
    store,
    mailer,
    scheduler,
    strategyRunner,
    generator,
    jarvis,
    mcpPath,
    stopAll,
  };
}

async function main() {
  const { app, config, store, mcpPath, stopAll } = await createApp();

  const httpServer = app.listen(config.port, config.host, () => {
    console.log(`[mailing-mcp] Listening on http://${config.host}:${config.port}`);
    console.log(`[mailing-mcp] MCP endpoint: ${config.publicUrl}${mcpPath}`);
    console.log(`[mailing-mcp] Storage backend: ${store.backend}`);
    console.log(
      `[mailing-mcp] Keep-alive self-ping: ${
        config.keepAlive.intervalMinutes > 0
          ? `every ${config.keepAlive.intervalMinutes} min`
          : "disabled"
      }`
    );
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
    stopAll();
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
