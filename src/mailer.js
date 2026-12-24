import nodemailer from "nodemailer";
import { isValidEmail, normalizeEmail, sanitizeEmailInput } from "./store.js";

const MAIL_BATCH_SIZE = 5;

function formatRecipient(r) {
  return r.name ? `"${r.name.replace(/"/g, '\\"')}" <${r.email}>` : r.email;
}

function normalizeToArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function chunkRecipients(recipients) {
  const chunks = [];
  for (let i = 0; i < recipients.length; i += MAIL_BATCH_SIZE) {
    chunks.push(recipients.slice(i, i + MAIL_BATCH_SIZE));
  }
  return chunks;
}

export function parseAddress(raw) {
  const str = String(raw ?? "").trim();
  const match = str.match(/^"?([^"<]*)"?\s*<([^>]+)>$/);
  if (match) {
    const name = match[1].trim();
    const email = match[2].trim();
    return { email, ...(name ? { name } : {}) };
  }
  return { email: str };
}

function toBrevoRecipient(item) {
  if (typeof item === "string") return parseAddress(item);
  return { email: item.email, ...(item.name ? { name: item.name } : {}) };
}

export class Mailer {
  constructor(
    config,
    store,
    transportOverride = null,
    fetchOverride = null,
    sleepOverride = null
  ) {
    this.config = config;
    this.store = store;
    this._transporter = transportOverride;
    this._fetch = fetchOverride ?? globalThis.fetch;
    this._sleep =
      sleepOverride ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this._batchDelayMs = config.mail?.batchDelayMs ?? 120_000;
  }

  getFromAddress() {
    return this.config.mail?.from || this.config.smtp?.from || "";
  }

  getProvider() {
    const explicit = this.config.mail?.provider;
    if (explicit && explicit !== "auto") {
      return explicit;
    }
    if (this._transporter) return "smtp";
    if (this.config.mail?.brevoApiKey) return "brevo";
    if (this.config.mail?.resendApiKey) return "resend";
    if (this.config.mail?.webhookUrl) return "webhook";
    if (this.config.smtp?.host) return "smtp";
    return null;
  }

  getFallbackProvider() {
    const fallback = this.config.mail?.fallbackProvider;
    const primary = this.getProvider();
    if (!fallback || fallback === "auto" || fallback === primary) return null;
    if (!["brevo", "resend", "webhook", "smtp"].includes(fallback)) {
      throw new Error(
        `Invalid MAIL_FALLBACK_PROVIDER "${fallback}". Use brevo, resend, webhook, or smtp.`
      );
    }
    return fallback;
  }

  isConfigured() {
    const provider = this.getProvider();
    if (!provider) return false;
    if (provider === "webhook") return Boolean(this.config.mail?.webhookUrl);
    return Boolean(this.getFromAddress());
  }

  getTransporter() {
    if (this._transporter) return this._transporter;
    const { host, port, secure, user, pass } = this.config.smtp;
    if (!host) {
      throw new Error(
        "Mail provider is not configured. Set BREVO_API_KEY, RESEND_API_KEY, MAIL_WEBHOOK_URL, or SMTP_* environment variables."
      );
    }

    const transportOptions = {
      host,
      port,
      secure,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000,
    };
    if (user || pass) {
      transportOptions.auth = { user, pass };
    }

    this._transporter = nodemailer.createTransport(transportOptions);
    return this._transporter;
  }

  async verifyConnection() {
    const provider = this.getProvider();
    if (!provider) {
      throw new Error(
        "Mail provider is not configured. Set BREVO_API_KEY, RESEND_API_KEY, MAIL_WEBHOOK_URL, or SMTP_HOST."
      );
    }

    if (provider === "brevo") {
      const res = await this._fetch("https://api.brevo.com/v3/account", {
        headers: {
          "api-key": this.config.mail.brevoApiKey,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`Brevo API error (${res.status}): ${data.message || res.statusText}`);
      }
      return {
        ok: true,
        provider: "brevo",
        accountEmail: data.email ?? null,
        from: this.getFromAddress(),
      };
    }

    if (provider === "resend") {
      const res = await this._fetch("https://api.resend.com/domains", {
        headers: {
          Authorization: `Bearer ${this.config.mail.resendApiKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`Resend API error (${res.status}): ${data.message || res.statusText}`);
      }
      return {
        ok: true,
        provider: "resend",
        from: this.getFromAddress(),
      };
    }

    if (provider === "webhook") {
      const res = await this._fetch(this.config.mail.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "verify",
          ...(this.config.mail.webhookSecret ? { secret: this.config.mail.webhookSecret } : {}),
        }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `Mail webhook error (${res.status})`);
      }
      return {
        ok: true,
        provider: "webhook",
        from: data.email || this.getFromAddress(),
      };
    }

    const transporter = this.getTransporter();
    await transporter.verify();
    return {
      ok: true,
      provider: "smtp",
      host: this.config.smtp.host,
      port: this.config.smtp.port,
      secure: this.config.smtp.secure,
      from: this.getFromAddress(),
    };
  }

  async _dispatch({ provider, from, toList, ccList, bccList, replyTo, subject, text, html }) {
    if (provider === "brevo") {
      const sender = parseAddress(from);
      if (!isValidEmail(sender.email)) {
        throw new Error("MAIL_FROM or SMTP_FROM must contain a valid sender email for Brevo.");
      }

      const payload = {
        sender,
        to: toList.map(toBrevoRecipient),
        ...(ccList.length ? { cc: ccList.map(toBrevoRecipient) } : {}),
        ...(bccList.length ? { bcc: bccList.map(toBrevoRecipient) } : {}),
        ...(replyTo ? { replyTo: parseAddress(replyTo) } : {}),
        subject,
        ...(text ? { textContent: text } : {}),
        ...(html ? { htmlContent: html } : {}),
      };
      const res = await this._fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": this.config.mail.brevoApiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`Brevo send failed (${res.status}): ${data.message || res.statusText}`);
      }
      return {
        messageId: data.messageId ?? null,
        accepted: toList.map((r) => (typeof r === "string" ? r : r.email)),
        rejected: [],
      };
    }

    if (provider === "resend") {
      const payload = {
        from,
        to: toList.map((r) => (typeof r === "string" ? r : formatRecipient(r))),
        ...(ccList.length ? { cc: ccList } : {}),
        ...(bccList.length ? { bcc: bccList } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        subject,
        ...(text ? { text } : {}),
        ...(html ? { html } : {}),
      };
      const res = await this._fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.mail.resendApiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`Resend send failed (${res.status}): ${data.message || res.statusText}`);
      }
      return {
        messageId: data.id ?? null,
        accepted: toList.map((r) => (typeof r === "string" ? r : r.email)),
        rejected: [],
      };
    }

    if (provider === "webhook") {
      const sender = parseAddress(from);
      const payload = {
        action: "send",
        ...(this.config.mail.webhookSecret ? { secret: this.config.mail.webhookSecret } : {}),
        ...(sender.name ? { senderName: sender.name } : {}),
        to: toList.map((r) => (typeof r === "string" ? r : r.email)),
        ...(ccList.length ? { cc: ccList } : {}),
        ...(bccList.length ? { bcc: bccList } : {}),
        ...(replyTo ? { replyTo } : {}),
        subject,
        ...(text ? { text } : {}),
        ...(html ? { html } : {}),
      };
      const res = await this._fetch(this.config.mail.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `Mail webhook send failed (${res.status})`);
      }
      return {
        messageId: data.messageId ?? null,
        accepted: toList.map((r) => (typeof r === "string" ? r : r.email)),
        rejected: [],
      };
    }

    const transporter = this.getTransporter();
    const info = await transporter.sendMail({
      from,
      to: toList.map((r) => (typeof r === "string" ? r : formatRecipient(r))),
      ...(ccList.length ? { cc: ccList } : {}),
      ...(bccList.length ? { bcc: bccList.map((r) => (typeof r === "string" ? r : formatRecipient(r))) } : {}),
      ...(replyTo ? { replyTo } : {}),
      subject,
      ...(text ? { text } : {}),
      ...(html ? { html } : {}),
    });
    return {
      messageId: info.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
    };
  }

  async _dispatchWithFallback(dispatchArgs) {
    try {
      return {
        info: await this._dispatch(dispatchArgs),
        provider: dispatchArgs.provider,
        fallbackUsed: false,
      };
    } catch (primaryError) {
      const fallbackProvider = this.getFallbackProvider();
      if (!fallbackProvider) throw primaryError;

      try {
        return {
          info: await this._dispatch({
            ...dispatchArgs,
            provider: fallbackProvider,
          }),
          provider: fallbackProvider,
          fallbackUsed: true,
          primaryError,
        };
      } catch (fallbackError) {
        throw new Error(
          `${dispatchArgs.provider} send failed: ${primaryError.message}; ` +
          `${fallbackProvider} fallback failed: ${fallbackError.message}`
        );
      }

    }
  }

  async _waitBetweenBatches(batchIndex, batchCount) {
    if (batchIndex < batchCount - 1 && this._batchDelayMs > 0) {
      await this._sleep(this._batchDelayMs);
    }
  }

  async resolveRecipients({ to, groupIds, groupNames } = {}) {
    const collected = new Map();

    const addOne = (item) => {
      const rawEmail = typeof item === "string" ? item : item?.email ?? "";
      const email = sanitizeEmailInput(rawEmail);
      const name = typeof item === "object" && item?.name ? String(item.name).trim() : "";
      if (!isValidEmail(email)) {
        throw new Error(`Invalid email address: "${rawEmail}"`);
      }
      const key = normalizeEmail(email);
      const prev = collected.get(key);
      if (!prev || (!prev.name && name)) {
        collected.set(key, { email, ...(name ? { name } : {}) });
      }
    };

    for (const item of normalizeToArray(to)) {
      if (typeof item === "string" && item.includes(",")) {
        for (const part of item.split(",")) {
          if (part.trim()) addOne(part.trim());
        }
      } else {
        addOne(item);
      }
    }

    const groupRefs = [...normalizeToArray(groupIds), ...normalizeToArray(groupNames)];
    const resolvedGroups = [];
    const skippedNoEmail = [];
    for (const ref of groupRefs) {
      const group = await this.store.findGroup(ref);
      if (!group) {
        throw new Error(`Recipient group "${ref}" not found.`);
      }
      resolvedGroups.push({ id: group.id, name: group.name, count: group.recipients.length });
      for (const member of group.recipients) {
        const rawEmail = typeof member === "string" ? member : member?.email ?? "";
        if (!sanitizeEmailInput(rawEmail)) {
          skippedNoEmail.push({
            ...(member?.name ? { name: member.name } : {}),
            ...(member?.company ? { company: member.company } : {}),
            ...(member?.linkedinUrl ? { linkedinUrl: member.linkedinUrl } : {}),
            ...(member?.phone ? { phone: member.phone } : {}),
            ...(member?.otherContact ? { otherContact: member.otherContact } : {}),
          });
          continue;
        }
        addOne(member);
      }
    }

    const recipients = Array.from(collected.values());
    if (recipients.length === 0) {
      throw new Error(
        "At least one valid recipient with an email address (via 'to' or 'groupIds'/'groupNames') is required."
      );
    }

    return { recipients, resolvedGroups, skippedNoEmail };
  }

  async sendEmail({
    to,
    groupIds,
    groupNames,
    cc,
    bcc,
    subject,
    text,
    html,
    replyTo,
    sendMode = "to",
    scheduleId = null,
    enrollmentId = null,
    overrideReplied = false,
  }) {
    if (!subject || !String(subject).trim()) {
      throw new Error("Email subject is required.");
    }
    if (!text && !html) {
      throw new Error("Email content is required (provide 'text' or 'html').");
    }

    const provider = this.getProvider();
    if (!provider) {
      throw new Error(
        "Mail provider is not configured. Set BREVO_API_KEY, RESEND_API_KEY, MAIL_WEBHOOK_URL, or SMTP_* environment variables."
      );
    }

    const from = this.getFromAddress();
    if (!from && provider !== "webhook") {
      throw new Error("MAIL_FROM or SMTP_FROM (or SMTP_USER) must be configured to send emails.");
    }

    const { recipients: resolvedRecipients, resolvedGroups, skippedNoEmail } =
      await this.resolveRecipients({
        to,
        groupIds,
        groupNames,
      });

    const skippedReplied = [];
    const recipients = [];
    for (const r of resolvedRecipients) {
      if (!overrideReplied && typeof this.store.getContact === "function") {
        const contact = await this.store.getContact(r.email);
        if (contact && (contact.replied || contact.doNotEmail)) {
          skippedReplied.push({
            email: r.email,
            repliedAt: contact.repliedAt ?? null,
          });
          continue;
        }
      }
      recipients.push(r);
    }

    if (recipients.length === 0) {
      return {
        status: "skipped",
        reason: "All resolved recipients have replied or opted out.",
        skippedReplied,
        groups: resolvedGroups,
      };
    }

    const ccList = normalizeToArray(cc).filter(Boolean);
    const bccList = normalizeToArray(bcc).filter(Boolean);

    const results = [];
    const usedProviders = new Set();
    let fallbackUsed = false;
    try {
      if (sendMode === "individual") {
        const recipientChunks = chunkRecipients(recipients);
        for (let chunkIndex = 0; chunkIndex < recipientChunks.length; chunkIndex++) {
          for (const recipient of recipientChunks[chunkIndex]) {
            const dispatched = await this._dispatchWithFallback({
              provider,
              from,
              toList: [recipient],
              ccList,
              bccList,
              replyTo,
              subject,
              text,
              html,
            });
            usedProviders.add(dispatched.provider);
            fallbackUsed ||= dispatched.fallbackUsed;
            results.push({
              to: recipient.email,
              provider: dispatched.provider,
              ...dispatched.info,
            });
          }
          await this._waitBetweenBatches(chunkIndex, recipientChunks.length);
        }
      } else if (sendMode === "bcc") {
        const sender = parseAddress(from || recipients[0].email);
        const recipientChunks = chunkRecipients(recipients);
        for (let chunkIndex = 0; chunkIndex < recipientChunks.length; chunkIndex++) {
          const recipientChunk = recipientChunks[chunkIndex];
          const dispatched = await this._dispatchWithFallback({
            provider,
            from,
            toList: [sender],
            ccList,
            bccList: [...recipientChunk, ...bccList],
            replyTo,
            subject,
            text,
            html,
          });
          usedProviders.add(dispatched.provider);
          fallbackUsed ||= dispatched.fallbackUsed;
          results.push({
            bcc: recipientChunk.map((r) => r.email),
            provider: dispatched.provider,
            ...dispatched.info,
          });
          await this._waitBetweenBatches(chunkIndex, recipientChunks.length);
        }
      } else {
        const recipientChunks = chunkRecipients(recipients);
        for (let chunkIndex = 0; chunkIndex < recipientChunks.length; chunkIndex++) {
          const recipientChunk = recipientChunks[chunkIndex];
          const dispatched = await this._dispatchWithFallback({
            provider,
            from,
            toList: recipientChunk,
            ccList,
            bccList,
            replyTo,
            subject,
            text,
            html,
          });
          usedProviders.add(dispatched.provider);
          fallbackUsed ||= dispatched.fallbackUsed;
          results.push({
            to: recipientChunk.map((r) => r.email),
            provider: dispatched.provider,
            ...dispatched.info,
          });
          await this._waitBetweenBatches(chunkIndex, recipientChunks.length);
        }
      }

      if (typeof this.store.recordContactSent === "function") {
        for (const r of recipients) {
          await this.store.recordContactSent(r.email, { name: r.name });
        }
      }

      await this.store.appendLog({
        scheduleId,
        enrollmentId,
        provider: usedProviders.size === 1 ? [...usedProviders][0] : "mixed",
        providers: [...usedProviders],
        fallbackUsed,
        to: recipients.map((r) => r.email),
        groups: resolvedGroups.map((g) => g.name),
        subject,
        sendMode,
        status: "sent",
        messageIds: results.map((r) => r.messageId).filter(Boolean),
      });

      return {
        status: "sent",
        provider: usedProviders.size === 1 ? [...usedProviders][0] : "mixed",
        providers: [...usedProviders],
        fallbackUsed,
        recipientCount: recipients.length,
        recipients: recipients.map((r) => r.email),
        ...(skippedReplied.length ? { skippedReplied } : {}),
        ...(skippedNoEmail.length ? { skippedNoEmail } : {}),
        groups: resolvedGroups,
        sendMode,
        results,
      };
    } catch (err) {
      await this.store.appendLog({
        scheduleId,
        enrollmentId,
        provider,
        to: recipients.map((r) => r.email),
        groups: resolvedGroups.map((g) => g.name),
        subject,
        sendMode,
        status: "failed",
        error: err.message,
      });
      throw err;
    }
  }

  async checkReplies({ emails = [], sinceDays = 14 } = {}) {
    const replyUrl = this.config.mail?.replyCheckUrl;
    if (!replyUrl) {
      return {
        checked: false,
        reason: "MAIL_REPLY_CHECK_URL (or MAIL_WEBHOOK_URL) is not configured.",
        replies: [],
      };
    }

    const cleanEmails = Array.from(
      new Set(
        emails
          .map((e) => sanitizeEmailInput(e))
          .filter((e) => isValidEmail(e))
      )
    );
    if (cleanEmails.length === 0) {
      return { checked: true, checkedCount: 0, replies: [] };
    }

    const res = await this._fetch(replyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "checkReplies",
        ...(this.config.mail.webhookSecret ? { secret: this.config.mail.webhookSecret } : {}),
        emails: cleanEmails,
        sinceDays,
      }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Reply check failed (${res.status})`);
    }

    const found = Array.isArray(data.replies) ? data.replies : [];
    const marked = [];
    for (const item of found) {
      if (!item?.email || !isValidEmail(item.email)) continue;
      const result = await this.store.markContactReplied(item.email, {
        replied: true,
        snippet: item.snippet ?? "",
        subject: item.subject ?? "",
        source: "gmail-check",
        repliedAt: item.repliedAt ?? null,
      });
      marked.push({
        email: item.email,
        stoppedEnrollments: result.stoppedEnrollments,
        subject: item.subject ?? "",
      });
    }

    return {
      checked: true,
      checkedCount: cleanEmails.length,
      repliesFound: marked.length,
      replies: marked,
    };
  }
}
