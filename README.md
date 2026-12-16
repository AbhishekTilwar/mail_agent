# Mailing MCP (Node.js + Nodemailer + Firebase + Render + ChatGPT)

A remote **Model Context Protocol (MCP)** server built with Node.js, `@modelcontextprotocol/sdk` (Streamable HTTP), **Nodemailer**, **node-cron**, and **Firebase Firestore** storage. Deploy it on **Render** and connect it directly to **ChatGPT**.

## Features

- **Send emails immediately** (`send_email`) to one person, multiple people, or saved recipient groups (`to`, `bcc`, or `individual` per-recipient mode).
- **Manage recipient groups** (`create_group`, `list_groups`, `update_group`, `delete_group`).
- **Schedule emails** (`schedule_email`, `list_schedules`, `update_schedule`, `delete_schedule`, `trigger_schedule_now`):
  - `once` (specific ISO date/time)
  - `daily` (e.g. `09:00` in your timezone)
  - `weekly` (specific day(s) of week)
  - `monthly` (specific day of month)
  - `cron` (custom 5-field cron expression)
- **Firebase Firestore storage**: Groups, schedules, and delivery logs (`get_email_logs`) persist across Render restarts and redeploys (falls back to local `./data/store.json` if Firebase env vars are not set).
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

### Option B: Google Apps Script Web App (100% Free, sends directly from your Gmail)
1. Open [script.google.com](https://script.google.com/) signed into your Gmail and create a **New project**:
   ```javascript
   const SECRET = "change-me-secret";

   function doPost(e) {
     const body = JSON.parse(e.postData.contents || "{}");
     if (SECRET && body.secret !== SECRET) {
       return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Unauthorized" }))
         .setMimeType(ContentService.MimeType.JSON);
     }
     if (body.action === "verify") {
       return ContentService.createTextOutput(JSON.stringify({ ok: true, email: Session.getActiveUser().getEmail() }))
         .setMimeType(ContentService.MimeType.JSON);
     }
     const opts = {};
     if (body.html) opts.htmlBody = body.html;
     if (body.cc?.length) opts.cc = body.cc.join(",");
     if (body.bcc?.length) opts.bcc = body.bcc.join(",");
     if (body.replyTo) opts.replyTo = body.replyTo;
     if (body.senderName) opts.name = body.senderName;
     GmailApp.sendEmail((body.to || []).join(","), body.subject || "", body.text || "", opts);
     return ContentService.createTextOutput(JSON.stringify({ ok: true, messageId: "gas-" + Date.now() }))
       .setMimeType(ContentService.MimeType.JSON);
   }
   ```
2. Click **Deploy → New deployment → Web app** (*Execute as: Me*, *Who has access: Anyone*), authorize Gmail, and copy the Web App URL.
3. Set in Render:
   - `MAIL_WEBHOOK_URL=https://script.google.com/macros/s/.../exec`
   - `MAIL_WEBHOOK_SECRET=change-me-secret`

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
