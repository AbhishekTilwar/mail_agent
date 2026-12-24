import "dotenv/config";
import path from "node:path";

function parseBool(value, fallback = false) {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function parseIntOr(value, fallback) {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(overrides = {}) {
  const port = parseIntOr(overrides.port ?? process.env.PORT, 3000);
  const publicUrl = (
    overrides.publicUrl ??
    process.env.PUBLIC_URL ??
    process.env.RENDER_EXTERNAL_URL ??
    `http://localhost:${port}`
  ).replace(/\/+$/, "");

  const dataDir = path.resolve(
    overrides.dataDir ?? process.env.DATA_DIR ?? "./data"
  );

  const smtpPort = parseIntOr(overrides.smtpPort ?? process.env.SMTP_PORT, 587);
  const smtpSecure =
    overrides.smtpSecure !== undefined
      ? Boolean(overrides.smtpSecure)
      : parseBool(process.env.SMTP_SECURE, smtpPort === 465);

  const brevoApiKey = overrides.brevoApiKey ?? process.env.BREVO_API_KEY ?? "";
  const resendApiKey = overrides.resendApiKey ?? process.env.RESEND_API_KEY ?? "";
  const mailWebhookUrl = overrides.mailWebhookUrl ?? process.env.MAIL_WEBHOOK_URL ?? "";
  const mailWebhookSecret = overrides.mailWebhookSecret ?? process.env.MAIL_WEBHOOK_SECRET ?? "";
  const mailReplyCheckUrl =
    overrides.mailReplyCheckUrl ?? process.env.MAIL_REPLY_CHECK_URL ?? mailWebhookUrl;
  const mailProvider = String(
    overrides.mailProvider ?? process.env.MAIL_PROVIDER ?? "auto"
  )
    .trim()
    .toLowerCase();
  const mailFallbackProvider = String(
    overrides.mailFallbackProvider ??
      process.env.MAIL_FALLBACK_PROVIDER ??
      ""
  )
    .trim()
    .toLowerCase();

  const groqApiKey = overrides.groqApiKey ?? process.env.GROQ_API_KEY ?? "";
  const xaiApiKey = overrides.xaiApiKey ?? process.env.XAI_API_KEY ?? "";
  const genericLlmKey = overrides.llmApiKey ?? process.env.LLM_API_KEY ?? "";
  const llmApiKey = groqApiKey || xaiApiKey || genericLlmKey;
  const inferredLlmProvider = groqApiKey
    ? "groq"
    : xaiApiKey
    ? "xai"
    : llmApiKey.startsWith("gsk_")
    ? "groq"
    : llmApiKey.startsWith("xai-")
    ? "xai"
    : "openai-compatible";
  const llmBaseUrl = (
    overrides.llmBaseUrl ??
    process.env.LLM_BASE_URL ??
    (inferredLlmProvider === "groq"
      ? "https://api.groq.com/openai/v1"
      : inferredLlmProvider === "xai"
      ? "https://api.x.ai/v1"
      : "https://api.openai.com/v1")
  ).replace(/\/+$/, "");
  const llmModel =
    overrides.llmModel ??
    process.env.LLM_MODEL ??
    process.env.GROQ_MODEL ??
    (inferredLlmProvider === "groq"
      ? "llama-3.3-70b-versatile"
      : inferredLlmProvider === "xai"
      ? "grok-3-mini"
      : "gpt-4o-mini");

  const defaultKeepAlive = publicUrl.startsWith("https://") ? 10 : 0;
  const keepAliveMinutes = parseIntOr(
    overrides.keepAliveMinutes ?? process.env.KEEP_ALIVE_MINUTES,
    defaultKeepAlive
  );
  const replyCheckMinutes = parseIntOr(
    overrides.replyCheckMinutes ?? process.env.REPLY_CHECK_MINUTES,
    5
  );
  const batchDelayMinutes = Math.max(
    0,
    parseIntOr(
      overrides.mailBatchDelayMinutes ??
        process.env.MAIL_BATCH_DELAY_MINUTES,
      2
    )
  );

  const oauthPassword = overrides.oauthPassword ?? process.env.OAUTH_PASSWORD ?? "";
  const mcpApiKey = overrides.mcpApiKey ?? process.env.MCP_API_KEY ?? "";
  const mcpPathSecret = (overrides.mcpPathSecret ?? process.env.MCP_PATH_SECRET ?? "").replace(/^\/+|\/+$/g, "");
  const tokenSecret =
    overrides.tokenSecret ??
    process.env.TOKEN_SECRET ??
    (oauthPassword ? `mailing-mcp:${oauthPassword}` : "");

  const firebaseServiceAccountJson =
    overrides.firebaseServiceAccountJson ?? process.env.FIREBASE_SERVICE_ACCOUNT_JSON ?? "";
  const firebaseProjectId =
    overrides.firebaseProjectId ?? process.env.FIREBASE_PROJECT_ID ?? "";
  const firebaseClientEmail =
    overrides.firebaseClientEmail ?? process.env.FIREBASE_CLIENT_EMAIL ?? "";
  const firebasePrivateKey = (
    overrides.firebasePrivateKey ?? process.env.FIREBASE_PRIVATE_KEY ?? ""
  ).replace(/\\n/g, "\n");
  const firebaseCollectionPrefix =
    overrides.firebaseCollectionPrefix ?? process.env.FIREBASE_COLLECTION_PREFIX ?? "mailing_";

  const hasFirebase = Boolean(
    firebaseServiceAccountJson ||
      (firebaseProjectId && firebaseClientEmail && firebasePrivateKey) ||
      process.env.GOOGLE_APPLICATION_CREDENTIALS
  );

  return {
    port,
    host: overrides.host ?? process.env.HOST ?? "0.0.0.0",
    publicUrl,
    dataDir,
    defaultTimezone: overrides.defaultTimezone ?? process.env.DEFAULT_TIMEZONE ?? "UTC",
    storage: {
      backend: overrides.storageBackend ?? (hasFirebase ? "firebase" : "json"),
    },
    firebase: {
      serviceAccountJson: firebaseServiceAccountJson,
      projectId: firebaseProjectId,
      clientEmail: firebaseClientEmail,
      privateKey: firebasePrivateKey,
      collectionPrefix: firebaseCollectionPrefix,
      legacyCollection:
        overrides.firebaseLegacyCollection ??
        process.env.FIREBASE_LEGACY_COLLECTION ??
        "emailList",
    },
    llm: {
      provider: llmApiKey ? inferredLlmProvider : null,
      apiKey: llmApiKey,
      baseUrl: llmBaseUrl,
      model: llmModel,
    },
    keepAlive: {
      intervalMinutes: keepAliveMinutes,
      replyCheckMinutes,
    },
    mail: {
      provider: mailProvider,
      fallbackProvider: mailFallbackProvider,
      batchDelayMs: batchDelayMinutes * 60_000,
      from:
        overrides.mailFrom ??
        process.env.MAIL_FROM ??
        overrides.smtpFrom ??
        process.env.SMTP_FROM ??
        process.env.SMTP_USER ??
        "",
      brevoApiKey,
      resendApiKey,
      webhookUrl: mailWebhookUrl,
      webhookSecret: mailWebhookSecret,
      replyCheckUrl: mailReplyCheckUrl,
    },
    smtp: {
      host: overrides.smtpHost ?? process.env.SMTP_HOST ?? "",
      port: smtpPort,
      secure: smtpSecure,
      user: overrides.smtpUser ?? process.env.SMTP_USER ?? "",
      pass: overrides.smtpPass ?? process.env.SMTP_PASS ?? "",
      from:
        overrides.mailFrom ??
        process.env.MAIL_FROM ??
        overrides.smtpFrom ??
        process.env.SMTP_FROM ??
        process.env.SMTP_USER ??
        "",
    },
    auth: {
      oauthPassword,
      mcpApiKey,
      mcpPathSecret,
      tokenSecret,
      cronSecret: overrides.cronSecret ?? process.env.CRON_SECRET ?? "",
      jarvisToken: overrides.jarvisToken ?? process.env.JARVIS_TOKEN ?? "",
    },
  };
}
