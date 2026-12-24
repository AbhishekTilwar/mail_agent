# Mailing MCP (Node.js + Nodemailer + Firebase + Render + ChatGPT)

A remote **Model Context Protocol (MCP)** server built with Node.js, `@modelcontextprotocol/sdk` (Streamable HTTP), **Nodemailer**, **node-cron**, and **Firebase Firestore** storage. Deploy it on **Render** and connect it directly to **ChatGPT**.

## Features

- **Category-based groups & legacy import** (`create_group`, `add_contacts_to_group`, `list_groups`, `update_group`, `delete_group`, `list_legacy_email_list`, `import_legacy_email_list`) — organize contacts into categories like `HR` and `Leads`.
- **Automated follow-up strategies** (`create_strategy`, `list_strategies`, `enroll_group_in_strategy`, `list_enrollments`, `update_enrollment`):
  - Multi-step delays like `immediate`, `2d`, `1w`, `1 month` that **auto-enroll new contacts** added to a category.
  - **Groq / xAI Grok LLM generation** (`GROQ_API_KEY` or `XAI_API_KEY`) writes a fresh, non-repetitive email for each step based on previous sent history.
- **Reply detection & suppression** (`check_replies`, `mark_replied`, `POST /webhooks/reply`):
  - Automatically stops follow-ups and skips future sends when someone replies.
- **Send emails immediately or on cron** (`send_email`, `schedule_email`, `list_schedules`, `update_schedule`, `delete_schedule`, `trigger_schedule_now`).
- **Firebase Firestore storage**: Groups, contacts, strategies, enrollments, schedules, and delivery logs (`get_email_logs`) persist across Render restarts and redeploys (falls back to local `./data/store.json` if Firebase env vars are not set).
- **Keep-Alive**: Built-in self-ping (`KEEP_ALIVE_MINUTES=10`) plus `/cron/tick` endpoint.
- **Built-in OAuth 2.1 + PKCE** (`OAUTH_PASSWORD`): Securely connect ChatGPT's Custom MCP Connector without needing an external auth provider.

---

## 1. Local Setup

```bash
npm install
cp .env.example .env
# Edit .env with your SMTP, Firebase, and OAUTH_PASSWORD values
npm start
```

Run tests:

```bash
npm test
```

---

## 2. Firebase Firestore Setup

1. Go to the [Firebase Console](https://console.firebase.google.com/) and create (or open) a project.
2. Open **Build → Firestore Database → Create database** (Production or Test mode; Admin SDK bypasses client rules).
3. Go to **Project Settings → Service accounts → Generate new private key** to download the JSON key file.
4. Copy the entire JSON file as a single line (or base64 string) into the `FIREBASE_SERVICE_ACCOUNT_JSON` environment variable on Render.
   - Alternatively, set `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY` separately.

Collections created automatically (with default prefix `mailing_`):
- `mailing_groups`
- `mailing_schedules`
- `mailing_logs`

---

## 3. Mail Provider Setup (Render Free Tier vs SMTP)

> **Render Free Tier Note:** Render blocks outbound SMTP ports (`25`, `465`, `587`) on Free Web Services. To send emails from Render's Free Tier, use one of the **HTTPS (`port 443`)** options below (or upgrade Render to Starter to use `SMTP_*` directly).

### Option A: Brevo HTTPS API (Free 300 emails/day, works with Gmail sender)
1. Create a free account at [Brevo](https://www.brevo.com/) and verify your Gmail under **Senders & IP → Senders**.
2. Create an API key under **SMTP & API → API Keys**.
3. Set in Render:
   - `BREVO_API_KEY=xkeysib-...`
   - `MAIL_FROM="Mail Agent <yourname@gmail.com>"`

### Option B: Google Apps Script Web App (Send Gmail + Auto-Check Replies + Keep Render Awake)
1. Open [script.google.com](https://script.google.com/) signed into your Gmail and create a **New project**:
   ```javascript
   const SECRET = "change-me-secret";
   const RENDER_TICK_URL = "https://mail-agent-sqez.onrender.com/cron/tick";

   function doPost(e) {
     const body = JSON.parse(e.postData.contents || "{}");
     if (SECRET && body.secret !== SECRET) {
       return jsonOut({ ok: false, error: "Unauthorized" });
     }
     if (body.action === "verify") {
       return jsonOut({ ok: true, email: Session.getActiveUser().getEmail() });
     }
     if (body.action === "checkReplies") {
       const emails = Array.isArray(body.emails) ? body.emails : [];
       const days = Number(body.sinceDays || 14);
       const replies = [];
       for (const addr of emails) {
         const threads = GmailApp.search(`from:${addr} in:inbox newer_than:${days}d`, 0, 1);
         if (threads.length > 0) {
           const msgs = threads[0].getMessages();
           const lastMsg = msgs[msgs.length - 1];
           replies.push({
             email: addr,
             repliedAt: lastMsg.getDate().toISOString(),
             subject: lastMsg.getSubject(),
             snippet: lastMsg.getPlainBody().slice(0, 300),
           });
         }
       }
       return jsonOut({ ok: true, replies });
     }
     const opts = {};
     if (body.html) opts.htmlBody = body.html;
     if (body.cc?.length) opts.cc = body.cc.join(",");
     if (body.bcc?.length) opts.bcc = body.bcc.join(",");
     if (body.replyTo) opts.replyTo = body.replyTo;
     if (body.senderName) opts.name = body.senderName;
     GmailApp.sendEmail((body.to || []).join(","), body.subject || "", body.text || "", opts);
     return jsonOut({ ok: true, messageId: "gas-" + Date.now() });
   }

   // Optional: Add a 5-minute Time-driven Trigger on keepAliveTick in Apps Script
   function keepAliveTick() {
     UrlFetchApp.fetch(RENDER_TICK_URL, { method: "post", muteHttpExceptions: true });
   }

   function jsonOut(obj) {
     return ContentService.createTextOutput(JSON.stringify(obj))
       .setMimeType(ContentService.MimeType.JSON);
   }
   ```
2. Click **Deploy → New deployment → Web app** (*Execute as: Me*, *Who has access: Anyone*), authorize Gmail, and copy the Web App URL.
3. Set in Render:
   - If using **Brevo** to send and Apps Script only to check Gmail replies: set `MAIL_REPLY_CHECK_URL=https://script.google.com/macros/s/.../exec` and `MAIL_WEBHOOK_SECRET=change-me-secret`.
   - If using Apps Script to both send and check replies: set `MAIL_WEBHOOK_URL` instead.
   - To automatically use Gmail when Brevo fails, set:
     ```env
     MAIL_PROVIDER=brevo
     MAIL_FALLBACK_PROVIDER=webhook
     BREVO_API_KEY=...
     MAIL_WEBHOOK_URL=https://script.google.com/macros/s/.../exec
     MAIL_WEBHOOK_SECRET=change-me-secret
     MAIL_FROM="Your Name <yourgmail@gmail.com>"
     ```
     The server retries a failed Brevo delivery through the Gmail webhook and records the provider that actually sent it.

   - Sends to more than five recipients are automatically split into batches of five. The server waits two minutes between batches (`MAIL_BATCH_DELAY_MINUTES=2`).

### Groq / xAI Grok LLM (For Unique Follow-up Emails)
- Set `GROQ_API_KEY=gsk_...` (default model `llama-3.3-70b-versatile`) or `XAI_API_KEY=xai-...` (default model `grok-3-mini`).
- Every step in a strategy receives the previous emails sent to that recipient so the LLM writes a fresh angle instead of repeating itself.

### Option C: Resend HTTPS API (Free 100 emails/day)
- `RESEND_API_KEY=re_...`
- `MAIL_FROM="Mail Agent <you@yourdomain.com>"`

### Option D: Nodemailer SMTP (Local dev or Render Paid plans)
- `SMTP_HOST=smtp.gmail.com`
- `SMTP_PORT=587`
- `SMTP_SECURE=false`
- `SMTP_USER=yourname@gmail.com`
- `SMTP_PASS=your-16-char-app-password`
- `SMTP_FROM="Your Name <yourname@gmail.com>"`

---

## 4. Deploy on Render

1. Push this project to a GitHub repository.
2. In Render, click **New → Blueprint** (uses `render.yaml`) or **New → Web Service** connected to your repo:
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/health`
3. Add environment variables in Render Dashboard:
   - `PUBLIC_URL`: `https://your-service-name.onrender.com`
   - `DEFAULT_TIMEZONE`: e.g. `Asia/Kolkata` or `UTC`
   - `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
   - `FIREBASE_SERVICE_ACCOUNT_JSON` (your Firebase service account JSON)
   - `OAUTH_PASSWORD`: a strong password you will enter when connecting ChatGPT

> **Important Note for Render Free Tier:**
> Render Free Web Services sleep after 15 minutes of no incoming HTTP traffic, which pauses in-process `node-cron` timers. To ensure daily/scheduled emails always fire on time on the free tier, either:
> - Set up a free ping monitor (e.g. UptimeRobot or cron-job.org) to hit `GET https://your-service.onrender.com/health` every 5–10 minutes (and optionally `POST /cron/tick`), **or**
> - Use Render's Starter (\$7/mo) always-on plan.

---

## 5. Connect to ChatGPT

1. In ChatGPT, go to **Settings → Connectors / Apps → Advanced** and enable **Developer mode**.
2. Click **Create / Add custom MCP server**:
   - **Name**: `Mailing MCP`
   - **MCP Server URL**: `https://your-service-name.onrender.com/mcp`
   - **Authentication**:
     - If you set `OAUTH_PASSWORD`: choose **OAuth** (leave Client ID/Secret blank for Dynamic Client Registration, or complete the popup login using your `OAUTH_PASSWORD`).
     - If you did not set `OAUTH_PASSWORD`: choose **No authentication** (strongly recommended to set `MCP_PATH_SECRET` so your URL is `/mcp/<your-secret>`).
3. Start a new chat, enable the **Mailing MCP** connector, and try prompts like:
   - *"Verify my SMTP connection."*
   - *"Create a group called `team` with alice@example.com and bob@example.com."*
   - *"Schedule a daily email at 09:00 Asia/Kolkata to the `team` group reminding everyone to post standup."*
   - *"List my scheduled emails."*

---

## 6. Jarvis assistant API (Android app backend — same server, no separate backend)

The Jarvis Android app (`../android`) talks to **this** server. The extension lives in
`src/jarvis.js`, reuses this app's store (JSON `./data/store.json` keys `jarvis*`, or
Firestore collections `mailing_jarvis_*`), its LLM config (`GROQ_API_KEY` -> `XAI_API_KEY`
-> OpenAI-compatible), and fires reminders from the existing `/cron/tick`.

| Endpoint (also under `/jarvis/*`) | Purpose |
| --- | --- |
| `POST /api/assistant/chat` | Assistant chat: deterministic commands run instantly with no AI call; open-ended chat uses the configured LLM with a validated tool registry |
| `GET /api/assistant/history` · `GET /api/agent/activity` | Audit log of executed actions |
| `GET/POST /api/tasks`, `PATCH/DELETE /api/tasks/:id` | Task CRUD |
| `GET/POST /api/reminders`, `PATCH/DELETE /api/reminders/:id` | Reminder CRUD (due ones fire on `/cron/tick`) |
| `GET /api/emails/categories` · `GET /api/emails` | Delivery-log emails grouped by category (Recruiters/Finance/Important/Work/Personal/Promotions/Other) |
| `POST /api/device/register` · `POST /api/device/notifications` | Android device registration + pending push queue |
| `GET /api/health` | Jarvis health (LLM provider/model, auth on/off) |

Auth: set `JARVIS_TOKEN` and the app sends `Authorization: Bearer <token>` (falls back to
`MCP_API_KEY`); unset = open for local dev. The Android app works fully offline too —
the server adds sync, LLM chat, and email-log categories when reachable.
