import crypto from "node:crypto";

function base64UrlEncode(input) {
  return Buffer.from(input).toString("base64url");
}

function base64UrlDecode(str) {
  return Buffer.from(str, "base64url").toString("utf8");
}

function signPayload(payload, secret) {
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifySignedPayload(token, secret) {
  if (!token || !secret || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;

  const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(body));
    if (parsed.exp && Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""));
  const bufB = Buffer.from(String(b ?? ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isValidRedirectUri(uri) {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function getBaseUrl(req, config) {
  if (config.publicUrl && !config.publicUrl.includes("localhost")) {
    return config.publicUrl;
  }
  const proto = req.headers["x-forwarded-proto"]?.split(",")[0]?.trim() || req.protocol || "http";
  const host = req.headers["x-forwarded-host"]?.split(",")[0]?.trim() || req.get("host");
  return host ? `${proto}://${host}` : config.publicUrl;
}

export function getMcpPath(config) {
  return config.auth.mcpPathSecret ? `/mcp/${config.auth.mcpPathSecret}` : "/mcp";
}

export function registerAuthRoutes(app, config) {
  const { oauthPassword, tokenSecret } = config.auth;
  if (!oauthPassword) return;

  const mcpPath = getMcpPath(config);

  const protectedResourceHandler = (req, res) => {
    const baseUrl = getBaseUrl(req, config);
    res.json({
      resource: `${baseUrl}${mcpPath}`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools", "offline_access"],
    });
  };

  const authServerMetadataHandler = (req, res) => {
    const baseUrl = getBaseUrl(req, config);
    res.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "client_secret_basic",
      ],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:tools", "offline_access"],
    });
  };

  app.get("/.well-known/oauth-protected-resource", protectedResourceHandler);
  app.get(/^\/\.well-known\/oauth-protected-resource\/.*/, protectedResourceHandler);

  app.get("/.well-known/oauth-authorization-server", authServerMetadataHandler);
  app.get(/^\/\.well-known\/oauth-authorization-server\/.*/, authServerMetadataHandler);
  app.get("/.well-known/openid-configuration", authServerMetadataHandler);
  app.get(/^\/\.well-known\/openid-configuration\/.*/, authServerMetadataHandler);
  app.get(`${mcpPath}/.well-known/oauth-authorization-server`, authServerMetadataHandler);
  app.get(`${mcpPath}/.well-known/openid-configuration`, authServerMetadataHandler);

  // Dynamic Client Registration (RFC 7591)
  app.post("/oauth/register", (req, res) => {
    const body = req.body ?? {};
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const clientId = `mcp_client_${crypto.randomUUID().slice(0, 12)}`;
    res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: body.client_name ?? "MCP Client",
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: body.token_endpoint_auth_method ?? "none",
    });
  });

  // Authorization page
  app.get("/oauth/authorize", (req, res) => {
    const {
      client_id = "",
      redirect_uri = "",
      state = "",
      code_challenge = "",
      code_challenge_method = "S256",
      scope = "mcp:tools",
      error = "",
    } = req.query;

    if (!isValidRedirectUri(String(redirect_uri))) {
      return res.status(400).send("Invalid redirect_uri");
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Mailing MCP</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; width: 100%; max-width: 380px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    h1 { font-size: 1.25rem; margin: 0 0 8px; }
    p { color: #94a3b8; font-size: 0.9rem; margin: 0 0 20px; line-height: 1.4; }
    label { display: block; font-size: 0.85rem; margin-bottom: 6px; color: #cbd5e1; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 1rem; margin-bottom: 16px; }
    button { width: 100%; padding: 10px 14px; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button:hover { background: #2563eb; }
    .error { background: #7f1d1d; color: #fecaca; padding: 10px; border-radius: 8px; font-size: 0.85rem; margin-bottom: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect Mailing MCP</h1>
    <p>Enter your server's <code>OAUTH_PASSWORD</code> to allow this client to send and schedule emails.</p>
    ${error ? `<div class="error">${escapeHtml(error)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(client_id)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirect_uri)}" />
      <input type="hidden" name="state" value="${escapeHtml(state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(code_challenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(code_challenge_method)}" />
      <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
      <label for="password">Server Password</label>
      <input id="password" name="password" type="password" required autofocus />
      <button type="submit">Authorize Connection</button>
    </form>
  </div>
</body>
</html>`);
  });

  app.post("/oauth/authorize", (req, res) => {
    const {
      password = "",
      client_id = "",
      redirect_uri = "",
      state = "",
      code_challenge = "",
      code_challenge_method = "S256",
      scope = "mcp:tools",
    } = req.body ?? {};

    if (!isValidRedirectUri(String(redirect_uri))) {
      return res.status(400).send("Invalid redirect_uri");
    }

    if (!safeEqual(password, oauthPassword)) {
      const retryUrl = new URL("/oauth/authorize", "http://localhost");
      retryUrl.searchParams.set("client_id", String(client_id));
      retryUrl.searchParams.set("redirect_uri", String(redirect_uri));
      if (state) retryUrl.searchParams.set("state", String(state));
      if (code_challenge) retryUrl.searchParams.set("code_challenge", String(code_challenge));
      retryUrl.searchParams.set("code_challenge_method", String(code_challenge_method));
      retryUrl.searchParams.set("scope", String(scope));
      retryUrl.searchParams.set("error", "Incorrect password. Please try again.");
      return res.redirect(`${retryUrl.pathname}${retryUrl.search}`);
    }

    const code = signPayload(
      {
        type: "auth_code",
        client_id,
        redirect_uri,
        code_challenge,
        code_challenge_method,
        scope,
        exp: Date.now() + 5 * 60 * 1000,
      },
      tokenSecret
    );

    const target = new URL(String(redirect_uri));
    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", String(state));
    return res.redirect(target.toString());
  });

  app.post("/oauth/token", (req, res) => {
    const {
      grant_type,
      code,
      redirect_uri,
      code_verifier,
      refresh_token,
    } = req.body ?? {};

    if (grant_type === "authorization_code") {
      const payload = verifySignedPayload(code, tokenSecret);
      if (!payload || payload.type !== "auth_code") {
        return res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired authorization code." });
      }
      if (payload.redirect_uri && redirect_uri && payload.redirect_uri !== redirect_uri) {
        return res.status(400).json({ error: "invalid_grant", error_description: "redirect_uri mismatch." });
      }
      if (payload.code_challenge) {
        if (!code_verifier) {
          return res.status(400).json({ error: "invalid_grant", error_description: "Missing code_verifier." });
        }
        if ((payload.code_challenge_method || "S256") !== "S256") {
          return res.status(400).json({ error: "invalid_grant", error_description: "Unsupported code_challenge_method." });
        }
        const computed = crypto
          .createHash("sha256")
          .update(String(code_verifier))
          .digest("base64url");
        if (!safeEqual(computed, payload.code_challenge)) {
          return res.status(400).json({ error: "invalid_grant", error_description: "Invalid PKCE code_verifier." });
        }
      }

      const accessToken = signPayload(
        { type: "access", scope: payload.scope || "mcp:tools", exp: Date.now() + 7 * 24 * 3600 * 1000 },
        tokenSecret
      );
      const nextRefresh = signPayload(
        { type: "refresh", scope: payload.scope || "mcp:tools", exp: Date.now() + 90 * 24 * 3600 * 1000 },
        tokenSecret
      );

      return res.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 7 * 24 * 3600,
        refresh_token: nextRefresh,
        scope: payload.scope || "mcp:tools",
      });
    }

    if (grant_type === "refresh_token") {
      const payload = verifySignedPayload(refresh_token, tokenSecret);
      if (!payload || payload.type !== "refresh") {
        return res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired refresh token." });
      }

      const accessToken = signPayload(
        { type: "access", scope: payload.scope || "mcp:tools", exp: Date.now() + 7 * 24 * 3600 * 1000 },
        tokenSecret
      );
      return res.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 7 * 24 * 3600,
        refresh_token,
        scope: payload.scope || "mcp:tools",
      });
    }

    return res.status(400).json({ error: "unsupported_grant_type" });
  });
}

export function createMcpAuthMiddleware(config) {
  const { oauthPassword, mcpApiKey, tokenSecret } = config.auth;

  return (req, res, next) => {
    if (!oauthPassword && !mcpApiKey) {
      return next();
    }

    const authHeader = req.headers.authorization ?? "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim() ?? "";

    if (mcpApiKey && token && safeEqual(token, mcpApiKey)) {
      return next();
    }

    if (oauthPassword && token) {
      const verified = verifySignedPayload(token, tokenSecret);
      if (verified && verified.type === "access") {
        return next();
      }
    }

    if (oauthPassword) {
      const baseUrl = getBaseUrl(req, config);
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
      );
    }

    return res.status(401).json({
      error: "unauthorized",
      message: "Valid Bearer token required.",
    });
  };
}
