import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/index.js";
import { FirestoreStore } from "../src/firebaseStore.js";
import { Mailer } from "../src/mailer.js";
import { loadConfig } from "../src/config.js";
import { buildScheduleSpec } from "../src/scheduler.js";
import { parseDelayToMinutes } from "../src/strategyRunner.js";

function createMockFirestore() {
  const collections = new Map();

  function getColData(name) {
    if (!collections.has(name)) {
      collections.set(name, new Map());
    }
    return collections.get(name);
  }

  function makeQuery(colName, filters = [], orderField = null, orderDir = "asc", maxCount = null) {
    return {
      where(field, op, value) {
        return makeQuery(colName, [...filters, { field, op, value }], orderField, orderDir, maxCount);
      },
      orderBy(field, dir = "asc") {
        return makeQuery(colName, filters, field, dir, maxCount);
      },
      limit(n) {
        return makeQuery(colName, filters, orderField, orderDir, n);
      },
      async get() {
        let items = Array.from(getColData(colName).values()).map((d) => structuredClone(d));
        for (const f of filters) {
          if (f.op === "==") {
            items = items.filter((item) => item[f.field] === f.value);
          }
        }
        if (orderField) {
          items.sort((a, b) => {
            const va = a[orderField] ?? "";
            const vb = b[orderField] ?? "";
            if (va < vb) return orderDir === "desc" ? 1 : -1;
            if (va > vb) return orderDir === "desc" ? -1 : 1;
            return 0;
          });
        }
        if (typeof maxCount === "number") {
          items = items.slice(0, maxCount);
        }
        return {
          empty: items.length === 0,
          docs: items.map((item) => ({ data: () => item })),
        };
      },
    };
  }

  return {
    collection(colName) {
      return {
        ...makeQuery(colName),
        doc(id) {
          return {
            async get() {
              const data = getColData(colName).get(id);
              return {
                exists: Boolean(data),
                data: () => (data ? structuredClone(data) : undefined),
              };
            },
            async set(value) {
              getColData(colName).set(id, structuredClone(value));
            },
            async delete() {
              getColData(colName).delete(id);
            },
          };
        },
      };
    },
  };
}

function createMockTransport() {
  const sent = [];
  return {
    sent,
    async verify() {
      return true;
    },
    async sendMail(mailOptions) {
      sent.push(mailOptions);
      return {
        messageId: `<msg-${sent.length}@mock.local>`,
        accepted: Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to],
        rejected: [],
      };
    },
  };
}

test("buildScheduleSpec builds valid cron expressions and rejects invalid inputs", () => {
  const daily = buildScheduleSpec({ frequency: "daily", time: "08:30", timezone: "Asia/Kolkata" });
  assert.equal(daily.cronExpression, "30 8 * * *");
  assert.equal(daily.timezone, "Asia/Kolkata");

  const weekly = buildScheduleSpec({
    frequency: "weekly",
    time: "14:05",
    dayOfWeek: ["mon", "fri"],
    timezone: "UTC",
  });
  assert.equal(weekly.cronExpression, "5 14 * * 1,5");

  const monthly = buildScheduleSpec({
    frequency: "monthly",
    time: "10:00",
    dayOfMonth: 15,
    timezone: "UTC",
  });
  assert.equal(monthly.cronExpression, "0 10 15 * *");

  assert.throws(() => buildScheduleSpec({ frequency: "daily", time: "25:00" }), /Invalid time/);
  assert.throws(() => buildScheduleSpec({ frequency: "daily", timezone: "Mars/Olympus" }), /Invalid IANA timezone/);
});

test("FirestoreStore supports groups, schedules, and logs CRUD", async () => {
  const mockDb = createMockFirestore();
  const store = new FirestoreStore({ collectionPrefix: "test_" }, mockDb);
  await store.init();

  const { group, created } = await store.upsertGroup({
    name: "Engineering",
    description: "Dev team",
    recipients: [
      { email: "alice@example.com", name: "Alice" },
      "bob@example.com",
      "ALICE@example.com",
    ],
  });
  assert.equal(created, true);
  assert.equal(group.recipients.length, 2);

  const updated = await store.updateGroup("engineering", {
    addRecipients: ["carol@example.com"],
    removeEmails: ["bob@example.com"],
  });
  assert.deepEqual(
    updated.recipients.map((r) => r.email),
    ["alice@example.com", "carol@example.com"]
  );

  const schedule = await store.addSchedule({
    name: "Daily Digest",
    to: ["alice@example.com"],
    groupIds: [group.id],
    subject: "Digest",
    text: "Hello",
    frequency: "daily",
    cronExpression: "0 9 * * *",
    timezone: "UTC",
    enabled: true,
    status: "active",
  });
  assert.ok(schedule.id.startsWith("sch_"));

  await store.appendLog({ to: ["alice@example.com"], subject: "Digest", status: "sent" });
  const logs = await store.listLogs(10);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, "sent");

  assert.equal(await store.deleteSchedule(schedule.id), true);
  assert.equal(await store.deleteGroup(group.id), true);
});

test("Mailer supports Brevo, Resend, and Webhook HTTPS providers", async () => {
  const mockDb = createMockFirestore();
  const store = new FirestoreStore({ collectionPrefix: "mail_" }, mockDb);
  await store.init();

  const requests = [];
  const fakeFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, method: init.method ?? "GET", headers: init.headers, body });
    if (url.includes("/v3/account")) {
      return new Response(JSON.stringify({ email: "owner@example.com" }), { status: 200 });
    }
    if (url.includes("/v3/smtp/email")) {
      return new Response(JSON.stringify({ messageId: "<brevo-1>" }), { status: 201 });
    }
    if (url.includes("/domains")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    if (url.includes("/emails")) {
      return new Response(JSON.stringify({ id: "resend-1" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, email: "gas@gmail.com", messageId: "gas-1" }), { status: 200 });
  };

  // Brevo
  const brevoMailer = new Mailer(
    loadConfig({ brevoApiKey: "xkeysib-test", mailFrom: "Mail Agent <sender@example.com>" }),
    store,
    null,
    fakeFetch
  );
  assert.equal((await brevoMailer.verifyConnection()).provider, "brevo");
  const brevoSent = await brevoMailer.sendEmail({
    to: "user@example.com",
    subject: "Brevo Hello",
    text: "Hi via Brevo",
  });
  assert.equal(brevoSent.provider, "brevo");
  assert.equal(brevoSent.results[0].messageId, "<brevo-1>");

  // Resend
  const resendMailer = new Mailer(
    loadConfig({ resendApiKey: "re_test", mailFrom: "Mail Agent <sender@example.com>" }),
    store,
    null,
    fakeFetch
  );
  assert.equal((await resendMailer.verifyConnection()).provider, "resend");
  const resendSent = await resendMailer.sendEmail({
    to: "user@example.com",
    subject: "Resend Hello",
    text: "Hi via Resend",
  });
  assert.equal(resendSent.provider, "resend");
  assert.equal(resendSent.results[0].messageId, "resend-1");

  // Webhook (Google Apps Script)
  const webhookMailer = new Mailer(
    loadConfig({
      mailWebhookUrl: "https://script.google.com/macros/s/demo/exec",
      mailWebhookSecret: "sec123",
      mailFrom: "Mail Agent <sender@gmail.com>",
    }),
    store,
    null,
    fakeFetch
  );
  assert.equal((await webhookMailer.verifyConnection()).provider, "webhook");
  const webhookSent = await webhookMailer.sendEmail({
    to: "user@example.com",
    subject: "Webhook Hello",
    text: "Hi via GAS",
  });
  assert.equal(webhookSent.provider, "webhook");
  assert.equal(webhookSent.results[0].messageId, "gas-1");
  assert.equal(requests.at(-1).body.secret, "sec123");
});

test("Mailer falls back from Brevo to Google Apps Script Gmail webhook", async () => {
  const mockDb = createMockFirestore();
  const store = new FirestoreStore({ collectionPrefix: "fallback_" }, mockDb);
  await store.init();

  const requests = [];
  const fakeFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, body });
    if (url.includes("/v3/smtp/email")) {
      return new Response(JSON.stringify({ message: "Brevo unavailable" }), { status: 503 });
    }
    return new Response(JSON.stringify({ ok: true, messageId: "gmail-1" }), { status: 200 });
  };

  const mailer = new Mailer(
    loadConfig({
      brevoApiKey: "xkeysib-test",
      mailFallbackProvider: "webhook",
      mailWebhookUrl: "https://script.google.com/macros/s/demo/exec",
      mailWebhookSecret: "sec123",
      mailFrom: "Mail Agent <sender@gmail.com>",
    }),
    store,
    null,
    fakeFetch
  );

  const sent = await mailer.sendEmail({
    to: "user@example.com",
    subject: "Fallback Hello",
    text: "Hi via Gmail",
  });

  assert.equal(sent.provider, "webhook");
  assert.equal(sent.fallbackUsed, true);
  assert.equal(sent.results[0].provider, "webhook");
  assert.equal(sent.results[0].messageId, "gmail-1");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.secret, "sec123");

  const logs = await store.listLogs(1);
  assert.equal(logs[0].provider, "webhook");
  assert.equal(logs[0].fallbackUsed, true);
});

test("Mailer sends more than five recipients in batches with a delay", async () => {
  const mockDb = createMockFirestore();
  const store = new FirestoreStore({ collectionPrefix: "batch_" }, mockDb);
  await store.init();

  const requests = [];
  const delays = [];
  const fakeFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, body });
    return new Response(JSON.stringify({ messageId: `batch-${requests.length}` }), {
      status: 201,
    });
  };

  const mailer = new Mailer(
    loadConfig({
      brevoApiKey: "xkeysib-test",
      mailFrom: "Mail Agent <sender@example.com>",
    }),
    store,
    null,
    fakeFetch,
    async (ms) => delays.push(ms)
  );

  const sent = await mailer.sendEmail({
    to: Array.from({ length: 6 }, (_, index) => `user${index + 1}@example.com`),
    subject: "Batch Hello",
    text: "Hi",
  });

  assert.equal(sent.recipientCount, 6);
  assert.equal(sent.results.length, 2);
  assert.equal(sent.results[0].to.length, 5);
  assert.equal(sent.results[1].to.length, 1);
  assert.deepEqual(delays, [120_000]);
  assert.equal(requests.length, 2);
});

test("MCP Server over Streamable HTTP with OAuth 2.1 PKCE and mocked Nodemailer", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mailing-mcp-test-"));
  const mockTransport = createMockTransport();
  const mockDb = createMockFirestore();
  const store = new FirestoreStore({ collectionPrefix: "int_" }, mockDb);
  await store.init();

  const { app, stopAll, mcpPath } = await createApp(
    {
      dataDir: tmpDir,
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      smtpUser: "sender@example.com",
      smtpPass: "secret",
      smtpFrom: "Mailer <sender@example.com>",
      oauthPassword: "super-secret-password",
      defaultTimezone: "UTC",
    },
    { store, transport: mockTransport, startBackground: false }
  );

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health endpoint
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, "ok");
    assert.equal(health.storageBackend, "firebase");
    assert.equal(health.smtpConfigured, true);

    // 2. Unauthenticated MCP probe should return 401 with WWW-Authenticate
    const unauthRes = await fetch(`${baseUrl}${mcpPath}`, { method: "POST" });
    assert.equal(unauthRes.status, 401);
    assert.match(unauthRes.headers.get("www-authenticate") ?? "", /oauth-protected-resource/);

    // 3. OAuth 2.1 discovery + DCR + PKCE flow
    const metaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.token_endpoint, `${baseUrl}/oauth/token`);
    assert.ok(meta.scopes_supported.includes("offline_access"));

    const pathMetaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server/mcp`);
    assert.equal(pathMetaRes.status, 200);
    const oidcRes = await fetch(`${baseUrl}/.well-known/openid-configuration`);
    assert.equal(oidcRes.status, 200);

    const regRes = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test Client",
        redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      }),
    });
    assert.equal(regRes.status, 201);
    const reg = await regRes.json();

    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";

    const authFormRes = await fetch(meta.authorization_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "manual",
      body: new URLSearchParams({
        password: "super-secret-password",
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        state: "xyz123",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp:tools",
      }),
    });
    assert.equal(authFormRes.status, 302);
    const location = new URL(authFormRes.headers.get("location"));
    const authCode = location.searchParams.get("code");
    assert.ok(authCode);
    assert.equal(location.searchParams.get("state"), "xyz123");

    const tokenRes = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
        client_id: reg.client_id,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenData = await tokenRes.json();
    assert.ok(tokenData.access_token);

    // 4. Connect real MCP Client over Streamable HTTP using the OAuth Bearer token
    const client = new Client({ name: "test-mcp-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}${mcpPath}`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
        },
      },
    });
    await client.connect(transport);

    const toolsList = await client.listTools();
    const toolNames = toolsList.tools.map((t) => t.name);
    assert.ok(toolNames.includes("send_email"));
    assert.ok(toolNames.includes("create_group"));
    assert.ok(toolNames.includes("schedule_email"));

    // Create a group
    const groupRes = await client.callTool({
      name: "create_group",
      arguments: {
        name: "Daily Team",
        recipients: [
          { email: "a@example.com", name: "Alice" },
          { email: "b@example.com", name: "Bob" },
        ],
      },
    });
    const groupPayload = JSON.parse(groupRes.content[0].text);
    assert.equal(groupPayload.created, true);

    // Send an immediate email to the group using BCC mode
    const sendRes = await client.callTool({
      name: "send_email",
      arguments: {
        groupNames: "Daily Team",
        subject: "Immediate Hello",
        text: "Hi everyone!",
        sendMode: "bcc",
      },
    });
    const sendPayload = JSON.parse(sendRes.content[0].text);
    assert.equal(sendPayload.status, "sent");
    assert.equal(sendPayload.recipientCount, 2);
    assert.equal(mockTransport.sent.length, 1);
    assert.equal(mockTransport.sent[0].bcc.length, 2);

    // Schedule a daily email
    const schedRes = await client.callTool({
      name: "schedule_email",
      arguments: {
        name: "Morning Update",
        groupNames: "Daily Team",
        to: "c@example.com",
        subject: "Daily Update",
        text: "Good morning!",
        frequency: "daily",
        time: "09:00",
        timezone: "Asia/Kolkata",
      },
    });
    const schedPayload = JSON.parse(schedRes.content[0].text);
    assert.equal(schedPayload.cronExpression, "0 9 * * *");
    assert.ok(schedPayload.nextRunAt);

    // Trigger schedule immediately
    const trigRes = await client.callTool({
      name: "trigger_schedule_now",
      arguments: { id: schedPayload.id },
    });
    const trigPayload = JSON.parse(trigRes.content[0].text);
    assert.equal(trigPayload.sendResult.recipientCount, 3);
    assert.equal(mockTransport.sent.length, 2);

    // Check logs
    const logsRes = await client.callTool({
      name: "get_email_logs",
      arguments: { limit: 10 },
    });
    const logsPayload = JSON.parse(logsRes.content[0].text);
    assert.equal(logsPayload.count, 2);

    await transport.close();
  } finally {
    stopAll();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Categories, legacy emailList import, Groq follow-up strategy, auto-enroll, and reply suppression", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mailing-mcp-strat-"));
  const mockTransport = createMockTransport();
  const mockDb = createMockFirestore();

  // Seed legacy Firestore emailList collection (including stray space in email)
  await mockDb.collection("emailList").doc("legacy1").set({
    name: "Kanumuri Saranya",
    email: "kanumuri .saranya@example.com",
  });
  await mockDb.collection("emailList").doc("legacy2").set({
    name: "Rahul Sharma",
    email: "rahul@example.com",
  });

  const store = new FirestoreStore({ collectionPrefix: "strat_" }, mockDb);
  await store.init();

  let llmCallCount = 0;
  const fakeFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    if (url.includes("/chat/completions")) {
      llmCallCount += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  subject: `Fresh angle #${llmCallCount} for ${body.model}`,
                  text: `Unique AI body #${llmCallCount}`,
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (body.action === "checkReplies") {
      return new Response(
        JSON.stringify({
          ok: true,
          replies: [
            {
              email: "rahul@example.com",
              subject: "Re: Fresh angle",
              snippet: "Interested! Let's talk tomorrow.",
              repliedAt: new Date().toISOString(),
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  assert.equal(parseDelayToMinutes("immediate"), 0);
  assert.equal(parseDelayToMinutes("2d"), 2880);
  assert.equal(parseDelayToMinutes("1w"), 10080);
  assert.equal(parseDelayToMinutes("1 month"), 43200);

  const { app, strategyRunner, mcpPath, stopAll } = await createApp(
    {
      dataDir: tmpDir,
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      smtpUser: "sender@example.com",
      smtpPass: "secret",
      smtpFrom: "Mailer <sender@example.com>",
      groqApiKey: "gsk_test_key",
      mailReplyCheckUrl: "https://script.google.com/macros/s/reply/exec",
      keepAliveMinutes: 0,
    },
    { store, transport: mockTransport, fetch: fakeFetch, startBackground: false }
  );

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const client = new Client({ name: "strat-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}${mcpPath}`));
    await client.connect(transport);

    // 1. Inspect legacy emailList
    const legacyRes = await client.callTool({ name: "list_legacy_email_list", arguments: {} });
    const legacyPayload = JSON.parse(legacyRes.content[0].text);
    assert.equal(legacyPayload.count, 2);
    assert.equal(legacyPayload.contacts[0].cleanedEmail, "kanumuri.saranya@example.com");
    assert.equal(legacyPayload.contacts[0].valid, true);

    // 2. Import legacy contacts into "HR" category
    const importRes = await client.callTool({
      name: "import_legacy_email_list",
      arguments: { targetGroup: "HR" },
    });
    const importPayload = JSON.parse(importRes.content[0].text);
    assert.equal(importPayload.importedCount, 2);

    // 3. Create follow-up strategy attached to "HR" (immediate, 2d, 1w, 1 month)
    const stratRes = await client.callTool({
      name: "create_strategy",
      arguments: {
        name: "HR Sequence",
        group: "HR",
        useAi: true,
        aiContext: "Recruiting partnership outreach",
        steps: [
          { delay: "immediate", aiPrompt: "Warm initial intro" },
          { delay: "2d", aiPrompt: "Polite 2-day bump with a new question" },
          { delay: "1w", aiPrompt: "Share a case study angle" },
          { delay: "1 month", aiPrompt: "Friendly final check-in" },
        ],
      },
    });
    const stratPayload = JSON.parse(stratRes.content[0].text);
    assert.equal(stratPayload.created, true);
    assert.equal(stratPayload.enrollmentSummary.enrolledCount, 2);
    // Immediate step 0 should have sent to both HR contacts using Groq LLM
    assert.equal(mockTransport.sent.length, 2);
    assert.equal(llmCallCount, 2);

    // 4. Add a new person to HR via add_contacts_to_group -> auto-enrolls & sends immediate step!
    const addRes = await client.callTool({
      name: "add_contacts_to_group",
      arguments: {
        group: "HR",
        contacts: [{ email: "newhr@example.com", name: "Priya" }],
      },
    });
    const addPayload = JSON.parse(addRes.content[0].text);
    assert.equal(addPayload.addedCount, 1);
    assert.equal(addPayload.enrollmentSummary.enrolledCount, 1);
    assert.equal(mockTransport.sent.length, 3);
    assert.equal(llmCallCount, 3);

    // 5. Check replies -> marks rahul@example.com as replied and stops their enrollment
    const replyRes = await client.callTool({ name: "check_replies", arguments: {} });
    const replyPayload = JSON.parse(replyRes.content[0].text);
    assert.equal(replyPayload.repliesFound, 1);

    const rahulEnr = await store.listEnrollments({ email: "rahul@example.com" });
    assert.equal(rahulEnr[0].status, "replied");

    // 6. Webhook reply for kanumuri.saranya@example.com
    const webhookRes = await fetch(`${baseUrl}/webhooks/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          {
            From: { Address: "kanumuri.saranya@example.com" },
            Subject: "Re: Intro",
            RawTextBody: "Thanks, let's connect.",
          },
        ],
      }),
    });
    assert.equal(webhookRes.status, 200);

    // 7. Sending to whole "HR" category should skip both replied contacts and only send to newhr@example.com!
    const groupSendRes = await client.callTool({
      name: "send_email",
      arguments: {
        groupNames: "HR",
        subject: "Quick update",
        text: "Update for active contacts",
        sendMode: "individual",
      },
    });
    const groupSendPayload = JSON.parse(groupSendRes.content[0].text);
    assert.equal(groupSendPayload.recipientCount, 1);
    assert.deepEqual(groupSendPayload.recipients, ["newhr@example.com"]);
    assert.equal(groupSendPayload.skippedReplied.length, 2);

    // Verify step 1 due simulation for newhr@example.com generates a different follow-up
    const newhrEnr = await store.listEnrollments({ email: "newhr@example.com" });
    await store.updateEnrollment(newhrEnr[0].id, {
      nextSendAt: new Date(Date.now() - 1000).toISOString(),
    });
    const tickRes = await strategyRunner.processDueEnrollments({ forceReplyCheck: false });
    assert.equal(tickRes.processedCount, 1);
    assert.equal(tickRes.processed[0].stepIndex, 1);
    assert.equal(llmCallCount, 4);

    await transport.close();
  } finally {
    stopAll();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Groups support LinkedIn/other-contact HR entries without email and skip them safely in mailer & strategy", async () => {
  const mockDb = createMockFirestore();
  const store = new FirestoreStore({ collectionPrefix: "test_" }, mockDb);
  await store.init();

  const { group, addedRecipients } = await store.upsertGroup({
    name: "HR",
    recipients: [
      {
        email: "hr1@acme.com",
        name: "Priya Sharma",
        company: "Acme",
        role: "Senior Recruiter",
        linkedinUrl: "https://www.linkedin.com/in/priya-sharma/",
      },
      {
        name: "Rohan Verma",
        company: "BetaCorp",
        role: "Talent Acquisition",
        linkedinUrl: "https://www.linkedin.com/in/rohan-verma/",
        phone: "+91-9876543210",
        notes: "Could not find email; connect on LinkedIn",
      },
      {
        name: "Ananya Rao",
        company: "GammaLabs",
        otherContact: "@ananya_hr on X",
      },
    ],
  });

  assert.equal(group.recipients.length, 3);
  assert.equal(addedRecipients.length, 3);
  assert.equal(group.recipients[1].linkedinUrl, "https://www.linkedin.com/in/rohan-verma/");
  assert.equal(group.recipients[1].email, undefined);

  // Re-adding the same LinkedIn contact without trailing slash dedupes and enriches
  const enriched = await store.addContactsToGroup("HR", [
    {
      name: "Rohan Verma",
      linkedinUrl: "https://www.linkedin.com/in/rohan-verma",
      notes: "Follow up next week on LinkedIn",
    },
  ]);
  assert.equal(enriched.addedRecipients.length, 0);
  assert.equal(enriched.group.recipients.length, 3);
  const rohan = enriched.group.recipients.find((r) => r.name === "Rohan Verma");
  assert.equal(rohan.notes, "Follow up next week on LinkedIn");

  // Mailer sends to email contacts and skips non-email contacts cleanly
  const transport = createMockTransport();
  const config = {
    mail: { provider: "smtp", from: "sender@example.com", batchDelayMs: 0 },
    smtp: { host: "smtp.example.com", from: "sender@example.com" },
    llm: { apiKey: "" },
    keepAlive: { replyCheckMinutes: 5 },
  };
  const mailer = new Mailer(config, store, transport);
  const sendRes = await mailer.sendEmail({
    groupNames: "HR",
    subject: "Hello HR",
    text: "Reaching out about engineering roles.",
  });
  assert.equal(sendRes.status, "sent");
  assert.equal(sendRes.recipientCount, 1);
  assert.deepEqual(sendRes.recipients, ["hr1@acme.com"]);
  assert.equal(sendRes.skippedNoEmail.length, 2);

  // Strategy enrollment enrolls email contacts and skips non-email contacts cleanly
  const { StrategyRunner } = await import("../src/strategyRunner.js");
  const { EmailContentGenerator } = await import("../src/llm.js");
  const strategyRunner = new StrategyRunner(
    config,
    store,
    mailer,
    new EmailContentGenerator(config)
  );
  const stratRes = await strategyRunner.createStrategy({
    name: "HR Sequence",
    group: "HR",
    useAi: false,
    steps: [{ delay: "2d", subjectTemplate: "Hi {{firstName}}", bodyTemplate: "Hello" }],
  });
  assert.equal(stratRes.enrollmentSummary.enrolledCount, 1);
  assert.equal(stratRes.enrollmentSummary.skippedNoEmail.length, 2);

  // Removing by LinkedIn URL works without affecting email contacts
  const afterRemove = await store.updateGroup("HR", {
    removeLinkedinUrls: ["https://www.linkedin.com/in/rohan-verma"],
  });
  assert.equal(afterRemove.recipients.length, 2);
  assert.equal(
    afterRemove.recipients.some((r) => r.name === "Rohan Verma"),
    false
  );
});
