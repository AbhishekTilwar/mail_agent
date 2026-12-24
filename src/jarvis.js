import crypto from "node:crypto";

/*
 * Jarvis assistant extension for the Mailing MCP server.
 *
 * NO separate backend: this module is mounted by src/index.js onto the existing
 * Mail Agent app, reusing its store (JSON/Firestore), its LLM config
 * (Groq -> xAI Grok -> OpenAI-compatible, see src/config.js + src/llm.js),
 * and its cron tick (reminders fire from /cron/tick alongside email schedules).
 *
 * Model routing:
 *  - Simple commands (add task, remind me, open app, show tasks...) are parsed
 *    deterministically — no AI call, works offline, instant.
 *  - Open-ended chat goes to the configured LLM (Groq/Grok primary).
 *  - Every action the LLM requests goes through the validated tool registry
 *    below and is written to the activity audit log.
 *
 * Routes are mounted under both /api/* (spec names) and /jarvis/* aliases.
 */

const uid = () => `jar_${crypto.randomUUID().slice(0, 12)}`;
const nowISO = () => new Date().toISOString();

const APP_ALIASES = {
  "chat gpt": "ChatGPT", chatgpt: "ChatGPT", gpt: "ChatGPT",
  whatsapp: "WhatsApp", youtube: "YouTube", gmail: "Gmail",
  instagram: "Instagram", "google maps": "Google Maps", maps: "Google Maps",
  chrome: "Chrome", settings: "Settings", camera: "Camera",
  phone: "Phone", grok: "Grok", spotify: "Spotify", telegram: "Telegram",
};

function titleCase(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function to24(h, meridiem) {
  if (!meridiem) return h;
  h = h % 12;
  return meridiem === "pm" ? h + 12 : h;
}

export function parseWhen(text) {
  const t = text.toLowerCase();
  const base = new Date();
  base.setSeconds(0, 0);
  const atTime = (d, m) => {
    if (m) d.setHours(to24(+m[1], m[3]), +(m[2] || 0), 0, 0);
    else d.setHours(9, 0, 0, 0);
    return d;
  };
  let m;
  if ((m = t.match(/tomorrow(?: at (\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?/))) {
    const d = new Date(base);
    d.setDate(d.getDate() + 1);
    return atTime(d, m[1] ? m : null).toISOString();
  }
  if ((m = t.match(/today at (\d{1,2})(?::(\d{2}))?\s*(am|pm)?/))) {
    return atTime(new Date(base), m).toISOString();
  }
  if ((m = t.match(/at (\d{1,2})(?::(\d{2}))?\s*(am|pm)?/))) {
    const d = atTime(new Date(base), m);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  if (/\bsaturday\b/.test(t)) {
    const d = new Date(base);
    d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7 || 7));
    d.setHours(9, 0, 0, 0);
    return d.toISOString();
  }
  if (/every monday/.test(t)) {
    const d = new Date(base);
    d.setDate(d.getDate() + ((1 - d.getDay() + 7) % 7 || 7));
    d.setHours(19, 0, 0, 0);
    return d.toISOString();
  }
  if ((m = t.match(/in (\d+) (minute|hour)s?/))) {
    const n = +m[1];
    return new Date(Date.now() + (m[2] === "hour" ? n * 3600e3 : n * 60e3)).toISOString();
  }
  return null;
}

const CATEGORY_RULES = [
  ["Recruiters", /\b(interview|recruit|hiring|talent|job opportunity|shortlisted|candidate)\b/i],
  ["Finance", /\b(invoice|payment|billing|receipt|bank|statement|tax|refund|salary)\b/i],
  ["Important", /\b(confirm|verification|security|urgent|action required|booking|ticket|flight)\b/i],
  ["Promotions", /\b(% off|sale|deal|promo|discount|offer ends|shop now|unsubscribe)\b/i],
  ["Work", /\b(standup|meeting|release|deadline|sprint|project|client|manager)\b/i],
  ["Personal", /\b(family|friend|birthday|dinner|weekend plans)\b/i],
];

export function categoriseEmail(subject = "", from = "", body = "") {
  const text = `${subject} ${from} ${body}`;
  for (const [cat, re] of CATEGORY_RULES) if (re.test(text)) return cat;
  return "Other";
}

function cleanTitle(v, fallback = "Untitled") {
  const s = String(v ?? "").trim().replace(/\s+/g, " ").slice(0, 200);
  return s || fallback;
}

export class JarvisService {
  constructor({ config, store, generator }) {
    this.config = config;
    this.store = store;
    this.generator = generator;
    this.pendingByDevice = new Map(); // deviceId -> [notifications] (also returned on register/poll)
  }

  async audit(action, detail, via = "api") {
    try {
      await this.store.appendJarvisActivity({
        id: uid(), action, detail: String(detail || "").slice(0, 300), via, at: nowISO(),
      });
    } catch { /* audit must never break a command */ }
  }

  /* ---- tasks ---- */
  async createTask(input, via = "api") {
    const task = {
      id: uid(),
      title: cleanTitle(input.title),
      description: String(input.description || "").slice(0, 1000),
      dueDate: input.dueDate || null,
      priority: ["low", "medium", "high"].includes(input.priority) ? input.priority : "medium",
      category: cleanTitle(input.category || "General", "General"),
      status: "pending",
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };
    await this.store.upsertJarvisTask(task);
    await this.audit("create_task", task.title, via);
    return task;
  }

  /* ---- reminders ---- */
  async createReminder(input, via = "api") {
    const when = input.scheduledAt && !isNaN(new Date(input.scheduledAt).getTime())
      ? new Date(input.scheduledAt).toISOString()
      : new Date(Date.now() + 3600e3).toISOString();
    const reminder = {
      id: uid(),
      title: cleanTitle(input.title, "Reminder"),
      scheduledAt: when,
      repeat: String(input.repeat || "none"),
      status: "pending",
      notifiedAt: null,
      completedAt: null,
      createdAt: nowISO(),
    };
    await this.store.upsertJarvisReminder(reminder);
    await this.audit("create_reminder", `${reminder.title} @ ${when}`, via);
    return reminder;
  }

  /** Called from the existing /cron/tick handler: fire due reminders, queue device pushes. */
  async tickReminders() {
    const fired = [];
    const reminders = await this.store.listJarvisReminders();
    const devices = await this.store.listJarvisDevices().catch(() => []);
    for (const r of reminders) {
      if (r.status !== "pending") continue;
      if (new Date(r.scheduledAt).getTime() > Date.now()) continue;
      r.status = "notified";
      r.notifiedAt = nowISO();
      if (r.repeat === "daily") {
        r.status = "pending";
        r.scheduledAt = new Date(new Date(r.scheduledAt).getTime() + 864e5).toISOString();
      } else if (String(r.repeat).startsWith("weekly")) {
        r.status = "pending";
        r.scheduledAt = new Date(new Date(r.scheduledAt).getTime() + 7 * 864e5).toISOString();
      }
      await this.store.upsertJarvisReminder(r);
      await this.audit("reminder_fired", `${r.title} @ ${r.scheduledAt}`, "scheduler");
      const note = { id: uid(), title: "Jarvis reminder", body: r.title, data: { type: "reminder", reminderId: r.id }, at: nowISO() };
      for (const d of devices) {
        const q = this.pendingByDevice.get(d.id) || [];
        q.unshift(note);
        this.pendingByDevice.set(d.id, q.slice(0, 20));
      }
      fired.push(r);
    }
    return fired;
  }

  /* ---- deterministic router (no AI call) ---- */
  async directCommand(text) {
    const t = text.trim();
    const low = t.toLowerCase();
    let m;

    if ((m = low.match(/^(?:open|launch|start) (.+?)(?: and ask:? (.+))?$/))) {
      const name = APP_ALIASES[m[1].trim()] || titleCase(m[1].trim());
      const original = t.match(/ask:? (.+)$/i);
      return {
        reply: `Opening ${name}.`,
        action: { type: "open_app", app: name, prompt: original ? original[1] : (m[2] || null) },
        source: "direct",
      };
    }

    if (/remind me/.test(low)) {
      const when = parseWhen(low);
      const title = t
        .replace(/remind me(?: to)?/i, "")
        .replace(/(tomorrow|today|every monday|on \w+day)( at [\d: ]*(am|pm)?)?/i, "")
        .replace(/at \d{1,2}(:\d{2})?\s*(am|pm)?/i, "")
        .replace(/in \d+ (minutes?|hours?)/i, "")
        .trim() || "Reminder";
      const r = await this.createReminder(
        { title: titleCase(title), scheduledAt: when, repeat: /every monday/i.test(low) ? "weekly:Monday" : /every day|daily/i.test(low) ? "daily" : "none" },
        "direct",
      );
      return { reply: `Reminder set: ${r.title} at ${new Date(r.scheduledAt).toLocaleString()}.`, action: { type: "create_reminder", reminder: r }, source: "direct" };
    }

    if ((m = low.match(/^(?:add|create)(?: task)? (.+?)(?: to .*tasks?)?(?: tomorrow| today| on \w+day)?$/)) && !/remind/.test(low)) {
      const task = await this.createTask({ title: titleCase(m[1].trim()) }, "direct");
      return { reply: `Added task: ${task.title}.`, action: { type: "create_task", task }, source: "direct" };
    }

    if (/^(show|list) (my )?(pending |open |all )?tasks/.test(low)) {
      const all = await this.store.listJarvisTasks();
      const open = low.includes("all") ? all : all.filter((x) => x.status !== "completed");
      return {
        reply: open.length ? `You have ${open.length} task(s): ${open.map((x) => x.title).join(", ")}.` : "No pending tasks.",
        action: { type: "list_tasks", tasks: open }, source: "direct",
      };
    }

    if ((m = low.match(/mark (.+?) (?:as )?completed/)) || (m = low.match(/complete task (.+)/))) {
      const tasks = await this.store.listJarvisTasks();
      const task = tasks.find((x) => x.title.toLowerCase().includes(m[1].trim()));
      if (task) {
        task.status = "completed";
        task.updatedAt = nowISO();
        await this.store.upsertJarvisTask(task);
        await this.audit("complete_task", task.title, "direct");
        return { reply: `Marked "${task.title}" as completed.`, action: { type: "complete_task", task }, source: "direct" };
      }
      return { reply: `I couldn't find a task matching "${m[1]}".`, source: "direct" };
    }

    if (/^(show|list) (my )?(pending )?reminders/.test(low)) {
      const all = await this.store.listJarvisReminders();
      const open = all.filter((x) => x.status === "pending");
      return {
        reply: open.length ? `Pending reminders: ${open.map((x) => `${x.title} @ ${new Date(x.scheduledAt).toLocaleTimeString()}`).join("; ")}` : "No pending reminders.",
        action: { type: "list_reminders", reminders: open }, source: "direct",
      };
    }

    if (/what time|current time/.test(low)) {
      return { reply: `It's ${new Date().toLocaleTimeString()}.`, action: { type: "get_current_time", time: nowISO() }, source: "direct" };
    }

    if (/summar/i.test(low) && /email/.test(low)) {
      const { counts, emails } = await this.emailCategories();
      return {
        reply: `Email categories: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "none yet"}.`,
        action: { type: "summarise_emails", counts, emails }, source: "direct",
      };
    }

    if (/daily summary|summary of my day/.test(low)) {
      const tasks = await this.store.listJarvisTasks();
      const rems = await this.store.listJarvisReminders();
      const open = tasks.filter((x) => x.status !== "completed").length;
      const pend = rems.filter((x) => x.status === "pending").length;
      return { reply: `Today: ${open} open task(s), ${pend} pending reminder(s).`, action: { type: "get_daily_summary", openTasks: open, pendingReminders: pend }, source: "direct" };
    }

    return null;
  }

  /* ---- email categories from this app's own delivery logs + groups ---- */
  async emailCategories() {
    const [logs, groups] = await Promise.all([
      this.store.listLogs(50).catch(() => []),
      this.store.listGroups().catch(() => []),
    ]);
    const emails = logs.map((l) => {
      const subject = l.subject || "(no subject)";
      const from = l.from || this.config.mail?.from || "";
      const body = l.bodyPreview || l.textPreview || l.preview || "";
      return {
        id: l.id, subject, from,
        to: Array.isArray(l.to) ? l.to.join(", ") : (l.to || l.email || ""),
        body, category: categoriseEmail(subject, from, body),
        date: l.sentAt || l.createdAt || null,
        status: l.status || "logged",
        provider: "mailing-logs",
      };
    });
    const counts = {};
    const grouped = {};
    for (const e of emails) {
      counts[e.category] = (counts[e.category] || 0) + 1;
      (grouped[e.category] ||= []).push(e);
    }
    return {
      categories: Object.keys(grouped),
      counts, emails: grouped, flat: emails,
      groups: groups.map((g) => ({ id: g.id, name: g.name, recipients: (g.recipients || []).length })),
      provider: "mailing-logs",
    };
  }

  /* ---- validated tool registry (LLM-requested actions) ---- */
  async executeTool(name, args = {}) {
    switch (name) {
      case "create_task":
        if (!cleanTitle(args.title, "")) throw new Error("create_task requires a title");
        return { type: name, task: await this.createTask(args, "llm") };
      case "create_reminder": {
        if (!cleanTitle(args.title, "")) throw new Error("create_reminder requires a title");
        const when = parseWhen(String(args.whenText || "")) || args.scheduledAt;
        return { type: name, reminder: await this.createReminder({ title: args.title, scheduledAt: when, repeat: args.repeat }, "llm") };
      }
      case "list_tasks": {
        const all = await this.store.listJarvisTasks();
        return { type: name, tasks: all.filter((t) => t.status !== "completed") };
      }
      case "list_reminders": {
        const all = await this.store.listJarvisReminders();
        return { type: name, reminders: all.filter((r) => r.status === "pending") };
      }
      case "complete_task": {
        const tasks = await this.store.listJarvisTasks();
        const task = tasks.find((t) => t.title.toLowerCase().includes(String(args.title || "").toLowerCase()));
        if (!task) throw new Error("task not found");
        task.status = "completed"; task.updatedAt = nowISO();
        await this.store.upsertJarvisTask(task);
        await this.audit("complete_task", task.title, "llm");
        return { type: name, task };
      }
      case "cancel_reminder": {
        const rems = await this.store.listJarvisReminders();
        const r = rems.find((x) => x.id === args.id || x.title.toLowerCase().includes(String(args.title || "").toLowerCase()));
        if (!r) throw new Error("reminder not found");
        r.status = "cancelled";
        await this.store.upsertJarvisReminder(r);
        await this.audit("cancel_reminder", r.title, "llm");
        return { type: name, reminder: r };
      }
      case "check_emails":
      case "summarise_email":
        return { type: name, emails: await this.emailCategories() };
      case "get_current_time":
        return { type: name, time: nowISO() };
      case "get_daily_summary": {
        const tasks = await this.store.listJarvisTasks();
        const rems = await this.store.listJarvisReminders();
        return { type: name, openTasks: tasks.filter((t) => t.status !== "completed").length, pendingReminders: rems.filter((r) => r.status === "pending").length };
      }
      case "open_android_app":
        return { type: name, app: cleanTitle(args.app, ""), prompt: args.prompt || null };
      default:
        throw new Error(`unknown tool: ${name}`);
    }
  }

  /* ---- LLM router (Groq/Grok via existing generator) ---- */
  async aiCommand(text) {
    if (!this.generator?.isConfigured?.()) return null;
    const system = [
      "You are Jarvis, a personal assistant inside a mail automation server.",
      'Reply with ONLY JSON: {"reply":"<short response>","tool":<null or one of create_task,list_tasks,complete_task,create_reminder,list_reminders,cancel_reminder,check_emails,summarise_email,get_daily_summary,get_current_time,open_android_app>,"args":{...}}.',
      'create_task args: {"title":"...","priority":"medium"}. create_reminder args: {"title":"...","scheduledAt":"<ISO-8601>","repeat":"none"}.',
      "Never claim an email was sent. Drafting only, and sending always needs user confirmation.",
    ].join(" ");
    let raw;
    try {
      raw = await this.generator.chat([
        { role: "system", content: system },
        { role: "user", content: text },
      ]);
    } catch (err) {
      console.warn("[jarvis] LLM unavailable:", err.message);
      return null;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    } catch {
      parsed = { reply: raw };
    }
    let action = null;
    if (parsed.tool) {
      try {
        action = await this.executeTool(parsed.tool, parsed.args || {});
      } catch (err) {
        parsed.reply = `I understood a ${parsed.tool} action, but it failed validation: ${err.message}`;
      }
    }
    await this.audit("ai_command", text.slice(0, 150), "router");
    return {
      reply: String(parsed.reply || raw).slice(0, 2000),
      action,
      source: `llm:${this.config.llm?.provider || "llm"}`,
    };
  }

  async chat(text) {
    const direct = await this.directCommand(text);
    if (direct) {
      await this.audit("chat", text.slice(0, 150), "direct");
      return direct;
    }
    const ai = await this.aiCommand(text);
    if (ai) return ai;
    return {
      reply: "I can add tasks, set reminders, open apps (\"open YouTube\"), summarise emails, or chat — try one of those. (No LLM key configured: set GROQ_API_KEY or XAI_API_KEY for open-ended chat.)",
      source: "local-fallback",
    };
  }
}

export function registerJarvisRoutes(app, { config, jarvis }) {
  const token = config.auth?.jarvisToken || config.auth?.mcpApiKey || "";
  const guard = (req, res, next) => {
    if (!token) return next();
    const provided = (req.headers.authorization || "").replace(/^Bearer\s+/i, "") || req.headers["x-jarvis-token"];
    if (provided === token) return next();
    return res.status(401).json({ error: "unauthorized — send Authorization: Bearer <JARVIS_TOKEN>" });
  };

  for (const prefix of ["/api", "/jarvis"]) {
    app.get(`${prefix}/health`, (_req, res) => res.json({
      ok: true, service: "jarvis (mailing-mcp extension)", time: nowISO(),
      llm: { configured: Boolean(config.llm?.apiKey), provider: config.llm?.provider || null, model: config.llm?.model || null },
      auth: Boolean(token),
    }));

    app.post(`${prefix}/assistant/chat`, guard, async (req, res) => {
      const text = String(req.body?.text || req.body?.message || "").trim();
      if (!text) return res.status(400).json({ error: "text is required" });
      return res.json(await jarvis.chat(text));
    });

    app.get(`${prefix}/assistant/history`, guard, async (_req, res) => {
      res.json({ activity: await jarvis.store.listJarvisActivity(100) });
    });

    app.get(`${prefix}/tasks`, guard, async (_req, res) => res.json({ tasks: await jarvis.store.listJarvisTasks() }));
    app.post(`${prefix}/tasks`, guard, async (req, res) => {
      if (!String(req.body?.title || "").trim()) return res.status(400).json({ error: "title required" });
      res.status(201).json({ task: await jarvis.createTask(req.body, "api") });
    });
    app.patch(`${prefix}/tasks/:id`, guard, async (req, res) => {
      const tasks = await jarvis.store.listJarvisTasks();
      const task = tasks.find((t) => t.id === req.params.id);
      if (!task) return res.status(404).json({ error: "task not found" });
      Object.assign(task, {
        title: req.body?.title ?? task.title,
        description: req.body?.description ?? task.description,
        dueDate: req.body?.dueDate ?? task.dueDate,
        priority: req.body?.priority ?? task.priority,
        category: req.body?.category ?? task.category,
        status: req.body?.status ?? task.status,
        updatedAt: nowISO(),
      });
      await jarvis.store.upsertJarvisTask(task);
      await jarvis.audit("update_task", task.title, "api");
      return res.json({ task });
    });
    app.delete(`${prefix}/tasks/:id`, guard, async (req, res) => {
      await jarvis.store.deleteJarvisTask(req.params.id);
      await jarvis.audit("delete_task", req.params.id, "api");
      return res.json({ ok: true });
    });

    app.get(`${prefix}/reminders`, guard, async (_req, res) => res.json({ reminders: await jarvis.store.listJarvisReminders() }));
    app.post(`${prefix}/reminders`, guard, async (req, res) => {
      if (!String(req.body?.title || "").trim()) return res.status(400).json({ error: "title required" });
      res.status(201).json({ reminder: await jarvis.createReminder(req.body, "api") });
    });
    app.patch(`${prefix}/reminders/:id`, guard, async (req, res) => {
      const rems = await jarvis.store.listJarvisReminders();
      const r = rems.find((x) => x.id === req.params.id);
      if (!r) return res.status(404).json({ error: "reminder not found" });
      Object.assign(r, {
        title: req.body?.title ?? r.title,
        scheduledAt: req.body?.scheduledAt ?? r.scheduledAt,
        repeat: req.body?.repeat ?? r.repeat,
        status: req.body?.status ?? r.status,
      });
      await jarvis.store.upsertJarvisReminder(r);
      await jarvis.audit("update_reminder", r.title, "api");
      return res.json({ reminder: r });
    });
    app.delete(`${prefix}/reminders/:id`, guard, async (req, res) => {
      await jarvis.store.deleteJarvisReminder(req.params.id);
      await jarvis.audit("delete_reminder", req.params.id, "api");
      return res.json({ ok: true });
    });

    app.get(`${prefix}/emails/categories`, guard, async (_req, res) => res.json(await jarvis.emailCategories()));
    app.get(`${prefix}/emails`, guard, async (_req, res) => {
      const cats = await jarvis.emailCategories();
      res.json({ emails: cats.flat, provider: cats.provider });
    });

    app.get(`${prefix}/agent/activity`, guard, async (_req, res) => res.json({ activity: await jarvis.store.listJarvisActivity(200) }));

    app.post(`${prefix}/device/register`, guard, async (req, res) => {
      const b = req.body || {};
      const existing = (await jarvis.store.listJarvisDevices().catch(() => [])).find((d) => d.id === b.deviceId);
      const device = {
        ...(existing || { createdAt: nowISO() }),
        id: b.deviceId || existing?.id || uid(),
        platform: b.platform || "android",
        model: b.model || existing?.model || "",
        fcmToken: b.fcmToken || existing?.fcmToken || null,
        lastSeen: nowISO(),
      };
      await jarvis.store.registerJarvisDevice(device);
      await jarvis.audit("device_register", device.model || device.id, "device");
      return res.json({ device, pending: jarvis.pendingByDevice.get(device.id) || [] });
    });
    app.post(`${prefix}/device/notifications`, guard, async (req, res) => {
      const b = req.body || {};
      const deviceId = b.deviceId || (await jarvis.store.listJarvisDevices().catch(() => []))[0]?.id;
      let pending = deviceId ? (jarvis.pendingByDevice.get(deviceId) || []) : [];
      if (Array.isArray(b.ackIds) && deviceId) {
        pending = pending.filter((p) => !b.ackIds.includes(p.id));
        jarvis.pendingByDevice.set(deviceId, pending);
      }
      return res.json({ pending });
    });
  }
}
