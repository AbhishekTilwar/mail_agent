import nodemailer from "nodemailer";
import { isValidEmail, normalizeEmail } from "./store.js";

function formatRecipient(r) {
  return r.name ? `"${r.name.replace(/"/g, '\\"')}" <${r.email}>` : r.email;
}

function normalizeToArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

export class Mailer {
  constructor(config, store, transportOverride = null) {
    this.config = config;
    this.store = store;
    this._transporter = transportOverride;
  }

  isConfigured() {
    const { host, from } = this.config.smtp;
    return Boolean(host && from);
  }

  getTransporter() {
    if (this._transporter) return this._transporter;
    const { host, port, secure, user, pass } = this.config.smtp;
    if (!host) {
      throw new Error(
        "SMTP is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM environment variables."
      );
    }

    const transportOptions = {
      host,
      port,
      secure,
    };
    if (user || pass) {
      transportOptions.auth = { user, pass };
    }

    this._transporter = nodemailer.createTransport(transportOptions);
    return this._transporter;
  }

  async verifyConnection() {
    const transporter = this.getTransporter();
    await transporter.verify();
    return {
      ok: true,
      host: this.config.smtp.host,
      port: this.config.smtp.port,
      secure: this.config.smtp.secure,
      from: this.config.smtp.from,
    };
  }

  async resolveRecipients({ to, groupIds, groupNames } = {}) {
    const collected = new Map();

    const addOne = (item) => {
      const email = String(typeof item === "string" ? item : item?.email ?? "").trim();
      const name = typeof item === "object" && item?.name ? String(item.name).trim() : "";
      if (!isValidEmail(email)) {
        throw new Error(`Invalid email address: "${email}"`);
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
    for (const ref of groupRefs) {
      const group = await this.store.findGroup(ref);
      if (!group) {
        throw new Error(`Recipient group "${ref}" not found.`);
      }
      resolvedGroups.push({ id: group.id, name: group.name, count: group.recipients.length });
      for (const member of group.recipients) {
        addOne(member);
      }
    }

    const recipients = Array.from(collected.values());
    if (recipients.length === 0) {
      throw new Error("At least one valid recipient (via 'to' or 'groupIds'/'groupNames') is required.");
    }

    return { recipients, resolvedGroups };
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
  }) {
    if (!subject || !String(subject).trim()) {
      throw new Error("Email subject is required.");
    }
    if (!text && !html) {
      throw new Error("Email content is required (provide 'text' or 'html').");
    }

    const { recipients, resolvedGroups } = await this.resolveRecipients({
      to,
      groupIds,
      groupNames,
    });

    const transporter = this.getTransporter();
    const from = this.config.smtp.from;
    if (!from) {
      throw new Error("SMTP_FROM (or SMTP_USER) must be configured to send emails.");
    }

    const formattedRecipients = recipients.map(formatRecipient);
    const ccList = normalizeToArray(cc).filter(Boolean);
    const bccList = normalizeToArray(bcc).filter(Boolean);

    const results = [];
    try {
      if (sendMode === "individual") {
        for (const recipient of recipients) {
          const info = await transporter.sendMail({
            from,
            to: formatRecipient(recipient),
            ...(ccList.length ? { cc: ccList } : {}),
            ...(bccList.length ? { bcc: bccList } : {}),
            ...(replyTo ? { replyTo } : {}),
            subject,
            ...(text ? { text } : {}),
            ...(html ? { html } : {}),
          });
          results.push({
            to: recipient.email,
            messageId: info.messageId,
            accepted: info.accepted,
            rejected: info.rejected,
          });
        }
      } else if (sendMode === "bcc") {
        const info = await transporter.sendMail({
          from,
          to: from,
          ...(ccList.length ? { cc: ccList } : {}),
          bcc: [...formattedRecipients, ...bccList],
          ...(replyTo ? { replyTo } : {}),
          subject,
          ...(text ? { text } : {}),
          ...(html ? { html } : {}),
        });
        results.push({
          bcc: recipients.map((r) => r.email),
          messageId: info.messageId,
          accepted: info.accepted,
          rejected: info.rejected,
        });
      } else {
        const info = await transporter.sendMail({
          from,
          to: formattedRecipients,
          ...(ccList.length ? { cc: ccList } : {}),
          ...(bccList.length ? { bcc: bccList } : {}),
          ...(replyTo ? { replyTo } : {}),
          subject,
          ...(text ? { text } : {}),
          ...(html ? { html } : {}),
        });
        results.push({
          to: recipients.map((r) => r.email),
          messageId: info.messageId,
          accepted: info.accepted,
          rejected: info.rejected,
        });
      }

      await this.store.appendLog({
        scheduleId,
        to: recipients.map((r) => r.email),
        groups: resolvedGroups.map((g) => g.name),
        subject,
        sendMode,
        status: "sent",
        messageIds: results.map((r) => r.messageId).filter(Boolean),
      });

      return {
        status: "sent",
        recipientCount: recipients.length,
        recipients: recipients.map((r) => r.email),
        groups: resolvedGroups,
        sendMode,
        results,
      };
    } catch (err) {
      await this.store.appendLog({
        scheduleId,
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
}
