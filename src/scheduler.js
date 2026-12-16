import cron from "node-cron";

const MAX_TIMEOUT_MS = 2_147_483_647; // ~24.8 days (Node.js 32-bit timer limit)

const DAY_MAP = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

export function validateTimezone(tz) {
  const timezone = String(tz || "UTC").trim();
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
    return timezone;
  } catch {
    throw new Error(`Invalid IANA timezone: "${timezone}" (examples: "UTC", "Asia/Kolkata", "America/New_York").`);
  }
}

export function parseTime(timeStr = "09:00") {
  const match = String(timeStr).trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) {
    throw new Error(`Invalid time "${timeStr}". Use 24-hour "HH:MM" format (e.g., "09:00", "18:30").`);
  }
  return {
    hour: Number.parseInt(match[1], 10),
    minute: Number.parseInt(match[2], 10),
  };
}

export function normalizeDaysOfWeek(dayOfWeek) {
  const items = Array.isArray(dayOfWeek) ? dayOfWeek : [dayOfWeek];
  const normalized = items.map((item) => {
    if (typeof item === "number" && Number.isInteger(item) && item >= 0 && item <= 7) {
      return item === 7 ? 0 : item;
    }
    const str = String(item ?? "").trim().toLowerCase();
    if (/^[0-7]$/.test(str)) {
      const n = Number.parseInt(str, 10);
      return n === 7 ? 0 : n;
    }
    if (str in DAY_MAP) {
      return DAY_MAP[str];
    }
    throw new Error(`Invalid dayOfWeek "${item}". Use 0-6 or sun..sat.`);
  });
  return Array.from(new Set(normalized)).join(",");
}

export function buildScheduleSpec({
  frequency,
  time = "09:00",
  dayOfWeek,
  dayOfMonth,
  cronExpression,
  runAt,
  timezone = "UTC",
}) {
  const validTz = validateTimezone(timezone);

  if (frequency === "once") {
    if (!runAt) {
      throw new Error(`"runAt" (ISO 8601 datetime) is required when frequency is "once".`);
    }
    const date = new Date(runAt);
    if (Number.isNaN(date.getTime())) {
      throw new Error(`Invalid "runAt" datetime: "${runAt}".`);
    }
    return {
      frequency: "once",
      cronExpression: null,
      runAt: date.toISOString(),
      timezone: validTz,
    };
  }

  if (frequency === "daily") {
    const { hour, minute } = parseTime(time);
    return {
      frequency: "daily",
      cronExpression: `${minute} ${hour} * * *`,
      runAt: null,
      timezone: validTz,
    };
  }

  if (frequency === "weekly") {
    if (dayOfWeek === undefined || dayOfWeek === null || dayOfWeek === "") {
      throw new Error(`"dayOfWeek" is required when frequency is "weekly" (e.g., "mon" or 1).`);
    }
    const { hour, minute } = parseTime(time);
    const days = normalizeDaysOfWeek(dayOfWeek);
    return {
      frequency: "weekly",
      cronExpression: `${minute} ${hour} * * ${days}`,
      runAt: null,
      timezone: validTz,
    };
  }

  if (frequency === "monthly") {
    const dom = Number.parseInt(dayOfMonth, 10);
    if (!Number.isInteger(dom) || dom < 1 || dom > 31) {
      throw new Error(`"dayOfMonth" must be an integer between 1 and 31.`);
    }
    const { hour, minute } = parseTime(time);
    return {
      frequency: "monthly",
      cronExpression: `${minute} ${hour} ${dom} * *`,
      runAt: null,
      timezone: validTz,
    };
  }

  if (frequency === "cron") {
    const expr = String(cronExpression ?? "").trim();
    if (!expr || !cron.validate(expr)) {
      throw new Error(`Invalid cronExpression "${cronExpression}". Expected standard 5-field cron (e.g., "0 9 * * 1-5").`);
    }
    return {
      frequency: "cron",
      cronExpression: expr,
      runAt: null,
      timezone: validTz,
    };
  }

  throw new Error(`Unsupported frequency "${frequency}".`);
}

export class EmailScheduler {
  constructor(config, store, mailer) {
    this.config = config;
    this.store = store;
    this.mailer = mailer;
    this.cronTasks = new Map();
    this.timers = new Map();
    this.running = new Set();
  }

  async init() {
    const schedules = await this.store.listSchedules();
    for (const schedule of schedules) {
      if (schedule.enabled && schedule.status !== "completed") {
        this.armSchedule(schedule);
      }
    }
  }

  disarmSchedule(id) {
    const task = this.cronTasks.get(id);
    if (task) {
      task.destroy();
      this.cronTasks.delete(id);
    }
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
  }

  armSchedule(schedule) {
    this.disarmSchedule(schedule.id);
    if (!schedule.enabled || schedule.status === "completed") {
      return null;
    }

    if (schedule.frequency === "once") {
      const targetMs = new Date(schedule.runAt).getTime();
      const scheduleChunk = () => {
        const remaining = targetMs - Date.now();
        if (remaining <= 0) {
          const timer = setTimeout(() => {
            this.timers.delete(schedule.id);
            this.executeSchedule(schedule.id).catch((err) => {
              console.error(`[scheduler] once execution failed for ${schedule.id}:`, err);
            });
          }, 50);
          timer.unref?.();
          this.timers.set(schedule.id, timer);
          return;
        }
        const delay = Math.min(remaining, MAX_TIMEOUT_MS);
        const timer = setTimeout(() => {
          this.timers.delete(schedule.id);
          if (targetMs - Date.now() > 0) {
            scheduleChunk();
          } else {
            this.executeSchedule(schedule.id).catch((err) => {
              console.error(`[scheduler] once execution failed for ${schedule.id}:`, err);
            });
          }
        }, delay);
        timer.unref?.();
        this.timers.set(schedule.id, timer);
      };
      scheduleChunk();
      return schedule.runAt;
    }

    const task = cron.schedule(
      schedule.cronExpression,
      () => {
        this.executeSchedule(schedule.id).catch((err) => {
          console.error(`[scheduler] cron execution failed for ${schedule.id}:`, err);
        });
      },
      {
        timezone: schedule.timezone || this.config.defaultTimezone,
        noOverlap: true,
      }
    );
    this.cronTasks.set(schedule.id, task);
    const next = task.getNextRun?.();
    return next ? next.toISOString() : null;
  }

  getNextRunAt(schedule) {
    if (!schedule.enabled || schedule.status === "completed") return null;
    if (schedule.frequency === "once") return schedule.runAt;
    const task = this.cronTasks.get(schedule.id);
    const next = task?.getNextRun?.();
    return next ? next.toISOString() : null;
  }

  async createSchedule(input) {
    // Validate recipients exist before saving
    await this.mailer.resolveRecipients({
      to: input.to,
      groupIds: input.groupIds,
      groupNames: input.groupNames,
    });

    if (!input.subject || !String(input.subject).trim()) {
      throw new Error("Email subject is required.");
    }
    if (!input.text && !input.html) {
      throw new Error("Email body is required ('text' or 'html').");
    }

    const spec = buildScheduleSpec({
      frequency: input.frequency,
      time: input.time,
      dayOfWeek: input.dayOfWeek,
      dayOfMonth: input.dayOfMonth,
      cronExpression: input.cronExpression,
      runAt: input.runAt,
      timezone: input.timezone ?? this.config.defaultTimezone,
    });

    const schedule = await this.store.addSchedule({
      name: String(input.name || input.subject).trim(),
      to: input.to ?? [],
      groupIds: input.groupIds ?? [],
      groupNames: input.groupNames ?? [],
      cc: input.cc ?? [],
      bcc: input.bcc ?? [],
      replyTo: input.replyTo ?? null,
      subject: String(input.subject).trim(),
      text: input.text ?? null,
      html: input.html ?? null,
      sendMode: input.sendMode ?? "to",
      frequency: spec.frequency,
      cronExpression: spec.cronExpression,
      runAt: spec.runAt,
      timezone: spec.timezone,
      maxRuns: input.maxRuns ?? null,
      enabled: input.enabled ?? true,
      status: input.enabled === false ? "paused" : "active",
    });

    const nextRunAt = this.armSchedule(schedule);
    return { ...schedule, nextRunAt };
  }

  async updateSchedule(id, updates) {
    const existing = await this.store.findSchedule(id);
    if (!existing) {
      throw new Error(`Schedule "${id}" not found.`);
    }

    const nextTo = updates.to !== undefined ? updates.to : existing.to;
    const nextGroupIds = updates.groupIds !== undefined ? updates.groupIds : existing.groupIds;
    const nextGroupNames = updates.groupNames !== undefined ? updates.groupNames : existing.groupNames;

    await this.mailer.resolveRecipients({
      to: nextTo,
      groupIds: nextGroupIds,
      groupNames: nextGroupNames,
    });

    const patch = {
      ...(updates.name !== undefined ? { name: String(updates.name).trim() } : {}),
      ...(updates.to !== undefined ? { to: updates.to } : {}),
      ...(updates.groupIds !== undefined ? { groupIds: updates.groupIds } : {}),
      ...(updates.groupNames !== undefined ? { groupNames: updates.groupNames } : {}),
      ...(updates.cc !== undefined ? { cc: updates.cc } : {}),
      ...(updates.bcc !== undefined ? { bcc: updates.bcc } : {}),
      ...(updates.replyTo !== undefined ? { replyTo: updates.replyTo } : {}),
      ...(updates.subject !== undefined ? { subject: String(updates.subject).trim() } : {}),
      ...(updates.text !== undefined ? { text: updates.text } : {}),
      ...(updates.html !== undefined ? { html: updates.html } : {}),
      ...(updates.sendMode !== undefined ? { sendMode: updates.sendMode } : {}),
      ...(updates.maxRuns !== undefined ? { maxRuns: updates.maxRuns } : {}),
    };

    const scheduleChanged =
      updates.frequency !== undefined ||
      updates.time !== undefined ||
      updates.dayOfWeek !== undefined ||
      updates.dayOfMonth !== undefined ||
      updates.cronExpression !== undefined ||
      updates.runAt !== undefined ||
      updates.timezone !== undefined;

    if (scheduleChanged) {
      const spec = buildScheduleSpec({
        frequency: updates.frequency ?? existing.frequency,
        time: updates.time,
        dayOfWeek: updates.dayOfWeek,
        dayOfMonth: updates.dayOfMonth,
        cronExpression: updates.cronExpression ?? existing.cronExpression,
        runAt: updates.runAt ?? existing.runAt,
        timezone: updates.timezone ?? existing.timezone,
      });
      Object.assign(patch, spec);
    }

    if (updates.enabled !== undefined) {
      patch.enabled = Boolean(updates.enabled);
      patch.status = patch.enabled ? "active" : "paused";
    }

    const updated = await this.store.updateSchedule(id, patch);
    const nextRunAt = this.armSchedule(updated);
    return { ...updated, nextRunAt };
  }

  async deleteSchedule(id) {
    this.disarmSchedule(id);
    return this.store.deleteSchedule(id);
  }

  async listSchedules() {
    const all = await this.store.listSchedules();
    return all.map((s) => ({
      ...s,
      nextRunAt: this.getNextRunAt(s),
    }));
  }

  async executeSchedule(id, { manual = false } = {}) {
    if (this.running.has(id)) {
      throw new Error(`Schedule "${id}" is already executing.`);
    }
    this.running.add(id);
    try {
      const schedule = await this.store.findSchedule(id);
      if (!schedule) {
        throw new Error(`Schedule "${id}" not found.`);
      }
      if (!manual && (!schedule.enabled || schedule.status === "completed")) {
        return { skipped: true, reason: "Schedule is disabled or completed." };
      }

      let sendResult = null;
      let sendError = null;
      try {
        sendResult = await this.mailer.sendEmail({
          to: schedule.to,
          groupIds: schedule.groupIds,
          groupNames: schedule.groupNames,
          cc: schedule.cc,
          bcc: schedule.bcc,
          replyTo: schedule.replyTo,
          subject: schedule.subject,
          text: schedule.text,
          html: schedule.html,
          sendMode: schedule.sendMode,
          scheduleId: schedule.id,
        });
      } catch (err) {
        sendError = err;
      }

      const nextRunCount = (schedule.runCount ?? 0) + 1;
      const hitMax =
        !manual &&
        ((schedule.frequency === "once") ||
          (schedule.maxRuns && nextRunCount >= schedule.maxRuns));

      const updated = await this.store.updateSchedule(id, {
        runCount: nextRunCount,
        lastRunAt: new Date().toISOString(),
        lastStatus: sendError ? "failed" : "sent",
        lastError: sendError ? sendError.message : null,
        ...(hitMax ? { enabled: false, status: "completed" } : {}),
      });

      if (hitMax) {
        this.disarmSchedule(id);
      }

      if (sendError) {
        throw sendError;
      }

      return {
        schedule: { ...updated, nextRunAt: this.getNextRunAt(updated) },
        sendResult,
      };
    } finally {
      this.running.delete(id);
    }
  }

  async tickDueSchedules() {
    const now = Date.now();
    const schedules = await this.store.listSchedules();
    const triggered = [];

    for (const schedule of schedules) {
      if (!schedule.enabled || schedule.status === "completed") continue;
      if (schedule.frequency === "once" && schedule.runAt) {
        const dueAt = new Date(schedule.runAt).getTime();
        if (dueAt <= now && (schedule.runCount ?? 0) === 0) {
          try {
            await this.executeSchedule(schedule.id);
            triggered.push({ id: schedule.id, status: "sent" });
          } catch (err) {
            triggered.push({ id: schedule.id, status: "failed", error: err.message });
          }
        }
      }
    }

    return triggered;
  }

  shutdown() {
    for (const id of [...this.cronTasks.keys(), ...this.timers.keys()]) {
      this.disarmSchedule(id);
    }
  }
}
