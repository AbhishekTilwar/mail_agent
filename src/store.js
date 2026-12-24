import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const MAX_LOGS = 200;

function emptyState() {
  return {
    groups: [],
    schedules: [],
    logs: [],
    contacts: {},
    strategies: [],
    enrollments: [],
    legacyEmailList: [],
    jarvisTasks: [],
    jarvisReminders: [],
    jarvisDevices: [],
    jarvisActivity: [],
  };
}

export function normalizeEmail(email) {
  return String(email ?? "").trim().toLowerCase();
}

export function sanitizeEmailInput(email) {
  return String(email ?? "").replace(/\s+/g, "").trim();
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email ?? "").trim());
}

export function normalizeLinkedinUrl(url) {
  return String(url ?? "")
    .trim()
    .toLowerCase()
    .replace(/\/+$/, "");
}

export function contactDedupeKey(item) {
  if (typeof item === "string") {
    return `email:${normalizeEmail(sanitizeEmailInput(item))}`;
  }
  const email = sanitizeEmailInput(item?.email ?? "");
  if (email) {
    return `email:${normalizeEmail(email)}`;
  }
  const linkedinUrl = normalizeLinkedinUrl(item?.linkedinUrl ?? "");
  if (linkedinUrl) {
    return `linkedin:${linkedinUrl}`;
  }
  const phone = String(item?.phone ?? "").trim().toLowerCase();
  if (phone) {
    return `phone:${phone}`;
  }
  const otherContact = String(item?.otherContact ?? "").trim().toLowerCase();
  if (otherContact) {
    return `other:${otherContact}`;
  }
  const website = String(item?.website ?? "").trim().toLowerCase();
  if (website) {
    return `website:${website}`;
  }
  const name = String(item?.name ?? "").trim().toLowerCase();
  const company = String(item?.company ?? "").trim().toLowerCase();
  return `name:${name}|${company}`;
}

export function contactDocId(email) {
  return `cnt_${crypto.createHash("sha256").update(normalizeEmail(email)).digest("hex").slice(0, 16)}`;
}

export function dedupeRecipients(items = []) {
  const seen = new Map();
  for (const item of items) {
    const isObj = typeof item === "object" && item !== null;
    const rawEmail = typeof item === "string" ? item : item?.email;
    const hasEmailInput = rawEmail !== undefined && rawEmail !== null && String(rawEmail).trim() !== "";
    const email = hasEmailInput ? sanitizeEmailInput(rawEmail) : "";
    if (hasEmailInput && !isValidEmail(email)) {
      throw new Error(`Invalid email address: "${rawEmail}"`);
    }

    const name = isObj && item.name ? String(item.name).trim() : "";
    const company = isObj && item.company ? String(item.company).trim() : "";
    const role = isObj && item.role ? String(item.role).trim() : "";
    const linkedinUrl = isObj && item.linkedinUrl ? String(item.linkedinUrl).trim() : "";
    const phone = isObj && item.phone ? String(item.phone).trim() : "";
    const website = isObj && item.website ? String(item.website).trim() : "";
    const otherContact = isObj && item.otherContact ? String(item.otherContact).trim() : "";
    const notes = isObj && item.notes ? String(item.notes).trim() : "";
    const tags = isObj && Array.isArray(item.tags) ? item.tags : undefined;

    if (!email && !linkedinUrl && !phone && !website && !otherContact && !name) {
      throw new Error(
        "Each contact must include at least an email, linkedinUrl, phone, website, otherContact, or name."
      );
    }

    const normalizedRecord = {
      ...(email ? { email } : {}),
      ...(name ? { name } : {}),
      ...(company ? { company } : {}),
      ...(role ? { role } : {}),
      ...(linkedinUrl ? { linkedinUrl } : {}),
      ...(phone ? { phone } : {}),
      ...(website ? { website } : {}),
      ...(otherContact ? { otherContact } : {}),
      ...(notes ? { notes } : {}),
      ...(tags ? { tags } : {}),
    };

    const key = contactDedupeKey(normalizedRecord);
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, {
        ...normalizedRecord,
        addedAt: isObj && item.addedAt ? item.addedAt : new Date().toISOString(),
      });
    } else {
      seen.set(key, {
        ...existing,
        ...normalizedRecord,
        ...(name && !existing.name ? { name } : {}),
      });
    }
  }
  return Array.from(seen.values());
}

export function mergeGroupUpdate(
  group,
  { name, description, addRecipients, removeEmails, removeLinkedinUrls, replaceRecipients, defaultStrategyId },
  conflictChecker
) {
  const next = { ...group };

  if (name !== undefined) {
    const cleanName = String(name).trim();
    if (!cleanName) throw new Error("Group name cannot be empty.");
    conflictChecker?.(cleanName, group.id);
    next.name = cleanName;
    next.nameLower = cleanName.toLowerCase();
  }

  if (description !== undefined) {
    next.description = String(description).trim();
  }

  if (defaultStrategyId !== undefined) {
    next.defaultStrategyId = defaultStrategyId || null;
  }

  const prevKeys = new Set((group.recipients ?? []).map((r) => contactDedupeKey(r)));
  let nextRecipients = [...(group.recipients ?? [])];

  if (Array.isArray(replaceRecipients)) {
    nextRecipients = dedupeRecipients(replaceRecipients);
  } else {
    if (Array.isArray(addRecipients) && addRecipients.length > 0) {
      nextRecipients = dedupeRecipients([...nextRecipients, ...addRecipients]);
    }
    if (Array.isArray(removeEmails) && removeEmails.length > 0) {
      const removeSet = new Set(removeEmails.map(normalizeEmail));
      nextRecipients = nextRecipients.filter(
        (r) => !r.email || !removeSet.has(normalizeEmail(r.email))
      );
    }
    if (Array.isArray(removeLinkedinUrls) && removeLinkedinUrls.length > 0) {
      const removeLinkedinSet = new Set(removeLinkedinUrls.map(normalizeLinkedinUrl));
      nextRecipients = nextRecipients.filter(
        (r) => !r.linkedinUrl || !removeLinkedinSet.has(normalizeLinkedinUrl(r.linkedinUrl))
      );
    }
  }

  const addedRecipients = nextRecipients.filter((r) => !prevKeys.has(contactDedupeKey(r)));
  next.recipients = nextRecipients;
  next.updatedAt = new Date().toISOString();

  return { updatedGroup: next, addedRecipients };
}

export class JsonStore {
  constructor(dataDir) {
    this.backend = "json";
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, "store.json");
    this.state = emptyState();
    this._writeQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      this.state = {
        groups: Array.isArray(parsed.groups) ? parsed.groups : [],
        schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [],
        logs: Array.isArray(parsed.logs) ? parsed.logs : [],
        contacts: parsed.contacts && typeof parsed.contacts === "object" ? parsed.contacts : {},
        strategies: Array.isArray(parsed.strategies) ? parsed.strategies : [],
        enrollments: Array.isArray(parsed.enrollments) ? parsed.enrollments : [],
        legacyEmailList: Array.isArray(parsed.legacyEmailList) ? parsed.legacyEmailList : [],
        jarvisTasks: Array.isArray(parsed.jarvisTasks) ? parsed.jarvisTasks : [],
        jarvisReminders: Array.isArray(parsed.jarvisReminders) ? parsed.jarvisReminders : [],
        jarvisDevices: Array.isArray(parsed.jarvisDevices) ? parsed.jarvisDevices : [],
        jarvisActivity: Array.isArray(parsed.jarvisActivity) ? parsed.jarvisActivity : [],
      };
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
      this.state = emptyState();
      await this._persist();
    }
  }

  async _persist() {
    const payload = JSON.stringify(this.state, null, 2);
    this._writeQueue = this._writeQueue.then(async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      const tmpPath = `${this.filePath}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmpPath, payload, "utf8");
      await fs.rename(tmpPath, this.filePath);
    });
    return this._writeQueue;
  }

  // --- Groups / Categories ---

  async listGroups() {
    return this.state.groups.map((g) => ({ ...g, recipients: [...g.recipients] }));
  }

  async findGroup(idOrName) {
    if (!idOrName) return null;
    const needle = String(idOrName).trim().toLowerCase();
    const match =
      this.state.groups.find(
        (g) => g.id === idOrName || g.name.toLowerCase() === needle
      ) ?? null;
    return match ? { ...match, recipients: [...match.recipients] } : null;
  }

  async upsertGroup({ name, description = "", recipients = [], defaultStrategyId = null }) {
    const cleanName = String(name).trim();
    if (!cleanName) throw new Error("Group name is required.");

    const deduped = dedupeRecipients(recipients);
    const now = new Date().toISOString();
    const existing = this.state.groups.find(
      (g) => g.name.toLowerCase() === cleanName.toLowerCase()
    );

    if (existing) {
      const prevKeys = new Set(existing.recipients.map((r) => contactDedupeKey(r)));
      existing.name = cleanName;
      existing.nameLower = cleanName.toLowerCase();
      existing.description = description ?? existing.description;
      existing.recipients = deduped;
      if (defaultStrategyId !== undefined && defaultStrategyId !== null) {
        existing.defaultStrategyId = defaultStrategyId;
      }
      existing.updatedAt = now;
      await this._persist();
      const addedRecipients = deduped.filter((r) => !prevKeys.has(contactDedupeKey(r)));
      return {
        group: { ...existing, recipients: [...existing.recipients] },
        created: false,
        addedRecipients,
      };
    }

    const group = {
      id: `grp_${crypto.randomUUID().slice(0, 8)}`,
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      description: String(description ?? "").trim(),
      recipients: deduped,
      defaultStrategyId: defaultStrategyId || null,
      createdAt: now,
      updatedAt: now,
    };
    this.state.groups.push(group);
    await this._persist();
    return {
      group: { ...group, recipients: [...group.recipients] },
      created: true,
      addedRecipients: [...deduped],
    };
  }

  async updateGroup(idOrName, updates) {
    const needle = String(idOrName ?? "").trim().toLowerCase();
    const idx = this.state.groups.findIndex(
      (g) => g.id === idOrName || g.name.toLowerCase() === needle
    );
    if (idx === -1) {
      throw new Error(`Group "${idOrName}" not found.`);
    }

    const { updatedGroup } = mergeGroupUpdate(
      this.state.groups[idx],
      updates,
      (cleanName, id) => {
        const conflict = this.state.groups.find(
          (g) => g.id !== id && g.name.toLowerCase() === cleanName.toLowerCase()
        );
        if (conflict) {
          throw new Error(`Another group named "${cleanName}" already exists.`);
        }
      }
    );

    this.state.groups[idx] = updatedGroup;
    await this._persist();
    return { ...updatedGroup, recipients: [...updatedGroup.recipients] };
  }

  async addContactsToGroup(idOrName, recipients) {
    const needle = String(idOrName ?? "").trim().toLowerCase();
    const idx = this.state.groups.findIndex(
      (g) => g.id === idOrName || g.name.toLowerCase() === needle
    );
    if (idx === -1) {
      throw new Error(`Group "${idOrName}" not found.`);
    }
    const { updatedGroup, addedRecipients } = mergeGroupUpdate(
      this.state.groups[idx],
      { addRecipients: recipients }
    );
    this.state.groups[idx] = updatedGroup;
    await this._persist();
    return {
      group: { ...updatedGroup, recipients: [...updatedGroup.recipients] },
      addedRecipients,
    };
  }

  async deleteGroup(idOrName) {
    const group = await this.findGroup(idOrName);
    if (!group) return false;
    this.state.groups = this.state.groups.filter((g) => g.id !== group.id);
    await this._persist();
    return true;
  }

  // --- Contacts / Reply Suppression ---

  async getContact(email) {
    const key = normalizeEmail(email);
    const contact = this.state.contacts[key];
    return contact ? { ...contact } : null;
  }

  async listContacts({ repliedOnly = false } = {}) {
    const all = Object.values(this.state.contacts).map((c) => ({ ...c }));
    return repliedOnly ? all.filter((c) => c.replied || c.doNotEmail) : all;
  }

  async markContactReplied(
    email,
    { replied = true, snippet = "", subject = "", source = "manual", repliedAt = null } = {}
  ) {
    const clean = sanitizeEmailInput(email);
    if (!isValidEmail(clean)) {
      throw new Error(`Invalid email address: "${email}"`);
    }
    const key = normalizeEmail(clean);
    const now = new Date().toISOString();
    const existing = this.state.contacts[key] ?? {
      id: contactDocId(clean),
      email: clean,
      name: "",
      totalSent: 0,
      createdAt: now,
    };
    const next = {
      ...existing,
      email: clean,
      replied: Boolean(replied),
      doNotEmail: Boolean(replied),
      repliedAt: replied ? repliedAt ?? now : null,
      replySnippet: replied ? String(snippet ?? "").slice(0, 500) : "",
      replySubject: replied ? String(subject ?? "").slice(0, 200) : "",
      replySource: replied ? source : null,
      updatedAt: now,
    };
    this.state.contacts[key] = next;

    let stoppedEnrollments = 0;
    if (replied) {
      for (const enr of this.state.enrollments) {
        if (normalizeEmail(enr.email) === key && enr.status === "active") {
          enr.status = "replied";
          enr.stoppedReason = `Replied (${source})`;
          enr.updatedAt = now;
          stoppedEnrollments += 1;
        }
      }
    }

    await this._persist();
    return { contact: { ...next }, stoppedEnrollments };
  }

  async recordContactSent(email, { name = "" } = {}) {
    const key = normalizeEmail(email);
    const now = new Date().toISOString();
    const existing = this.state.contacts[key] ?? {
      id: contactDocId(email),
      email: sanitizeEmailInput(email),
      name: "",
      replied: false,
      doNotEmail: false,
      totalSent: 0,
      createdAt: now,
    };
    const next = {
      ...existing,
      ...(name && !existing.name ? { name } : {}),
      totalSent: (existing.totalSent ?? 0) + 1,
      lastEmailedAt: now,
      updatedAt: now,
    };
    this.state.contacts[key] = next;
    await this._persist();
    return { ...next };
  }

  // --- Strategies ---

  async listStrategies() {
    return this.state.strategies.map((s) => ({ ...s, steps: [...(s.steps ?? [])] }));
  }

  async findStrategy(idOrName) {
    if (!idOrName) return null;
    const needle = String(idOrName).trim().toLowerCase();
    const match =
      this.state.strategies.find(
        (s) => s.id === idOrName || s.name.toLowerCase() === needle
      ) ?? null;
    return match ? { ...match, steps: [...(match.steps ?? [])] } : null;
  }

  async upsertStrategy(data) {
    const cleanName = String(data.name ?? "").trim();
    if (!cleanName) throw new Error("Strategy name is required.");
    const now = new Date().toISOString();
    const existing = this.state.strategies.find(
      (s) => s.id === data.id || s.name.toLowerCase() === cleanName.toLowerCase()
    );

    if (existing) {
      Object.assign(existing, {
        ...data,
        id: existing.id,
        name: cleanName,
        nameLower: cleanName.toLowerCase(),
        updatedAt: now,
      });
      await this._persist();
      return { strategy: { ...existing }, created: false };
    }

    const strategy = {
      id: `str_${crypto.randomUUID().slice(0, 8)}`,
      ...data,
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      createdAt: now,
      updatedAt: now,
    };
    this.state.strategies.push(strategy);
    await this._persist();
    return { strategy: { ...strategy }, created: true };
  }

  async deleteStrategy(idOrName) {
    const found = await this.findStrategy(idOrName);
    if (!found) return false;
    this.state.strategies = this.state.strategies.filter((s) => s.id !== found.id);
    await this._persist();
    return true;
  }

  // --- Enrollments ---

  async listEnrollments({ strategyId, groupId, status, email } = {}) {
    let list = this.state.enrollments.map((e) => ({ ...e }));
    if (strategyId) list = list.filter((e) => e.strategyId === strategyId);
    if (groupId) list = list.filter((e) => e.groupId === groupId);
    if (status) list = list.filter((e) => e.status === status);
    if (email) {
      const needle = normalizeEmail(email);
      list = list.filter((e) => normalizeEmail(e.email) === needle);
    }
    return list;
  }

  async findEnrollment(id) {
    const match = this.state.enrollments.find((e) => e.id === id) ?? null;
    return match ? { ...match } : null;
  }

  async findEnrollmentByStrategyAndEmail(strategyId, email) {
    const needle = normalizeEmail(email);
    const match =
      this.state.enrollments.find(
        (e) => e.strategyId === strategyId && normalizeEmail(e.email) === needle
      ) ?? null;
    return match ? { ...match } : null;
  }

  async addEnrollment(data) {
    const now = new Date().toISOString();
    const enrollment = {
      id: `enr_${crypto.randomUUID().slice(0, 8)}`,
      sentHistory: [],
      lastSentAt: null,
      lastError: null,
      ...data,
      createdAt: now,
      updatedAt: now,
    };
    this.state.enrollments.push(enrollment);
    await this._persist();
    return { ...enrollment };
  }

  async updateEnrollment(id, patch) {
    const enr = this.state.enrollments.find((e) => e.id === id);
    if (!enr) throw new Error(`Enrollment "${id}" not found.`);
    Object.assign(enr, patch, { updatedAt: new Date().toISOString() });
    await this._persist();
    return { ...enr };
  }

  // --- Legacy emailList ---

  async listLegacyEmailList() {
    return this.state.legacyEmailList.map((doc) => {
      const rawEmail = String(doc.email ?? "");
      const cleanedEmail = sanitizeEmailInput(rawEmail);
      return {
        id: doc.id,
        name: String(doc.name ?? "").trim(),
        rawEmail,
        cleanedEmail,
        valid: isValidEmail(cleanedEmail),
      };
    });
  }

  // --- Schedules ---

  async listSchedules() {
    return this.state.schedules.map((s) => ({ ...s }));
  }

  async findSchedule(id) {
    const match = this.state.schedules.find((s) => s.id === id) ?? null;
    return match ? { ...match } : null;
  }

  async addSchedule(scheduleData) {
    const now = new Date().toISOString();
    const schedule = {
      id: `sch_${crypto.randomUUID().slice(0, 8)}`,
      ...scheduleData,
      runCount: 0,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.state.schedules.push(schedule);
    await this._persist();
    return { ...schedule };
  }

  async updateSchedule(id, patch) {
    const schedule = this.state.schedules.find((s) => s.id === id);
    if (!schedule) {
      throw new Error(`Schedule "${id}" not found.`);
    }
    Object.assign(schedule, patch, { updatedAt: new Date().toISOString() });
    await this._persist();
    return { ...schedule };
  }

  async deleteSchedule(id) {
    const before = this.state.schedules.length;
    this.state.schedules = this.state.schedules.filter((s) => s.id !== id);
    if (this.state.schedules.length === before) return false;
    await this._persist();
    return true;
  }

  // --- Logs ---

  async listLogs(limit = 30) {
    return this.state.logs.slice(0, Math.max(1, limit));
  }

  async appendLog(entry) {
    const record = {
      id: `log_${crypto.randomUUID().slice(0, 8)}`,
      sentAt: new Date().toISOString(),
      ...entry,
    };
    this.state.logs.unshift(record);
    if (this.state.logs.length > MAX_LOGS) {
      this.state.logs.length = MAX_LOGS;
    }
    await this._persist();
    return record;
  }

  // --- Jarvis assistant (tasks / reminders / devices / activity) ---

  async listJarvisTasks() {
    return this.state.jarvisTasks.map((t) => ({ ...t }));
  }

  async upsertJarvisTask(task) {
    const idx = this.state.jarvisTasks.findIndex((t) => t.id === task.id);
    if (idx === -1) this.state.jarvisTasks.unshift({ ...task });
    else this.state.jarvisTasks[idx] = { ...task };
    await this._persist();
    return { ...task };
  }

  async deleteJarvisTask(id) {
    const before = this.state.jarvisTasks.length;
    this.state.jarvisTasks = this.state.jarvisTasks.filter((t) => t.id !== id);
    if (this.state.jarvisTasks.length === before) return false;
    await this._persist();
    return true;
  }

  async listJarvisReminders() {
    return this.state.jarvisReminders.map((r) => ({ ...r }));
  }

  async upsertJarvisReminder(reminder) {
    const idx = this.state.jarvisReminders.findIndex((r) => r.id === reminder.id);
    if (idx === -1) this.state.jarvisReminders.unshift({ ...reminder });
    else this.state.jarvisReminders[idx] = { ...reminder };
    await this._persist();
    return { ...reminder };
  }

  async deleteJarvisReminder(id) {
    const before = this.state.jarvisReminders.length;
    this.state.jarvisReminders = this.state.jarvisReminders.filter((r) => r.id !== id);
    if (this.state.jarvisReminders.length === before) return false;
    await this._persist();
    return true;
  }

  async listJarvisDevices() {
    return this.state.jarvisDevices.map((d) => ({ ...d }));
  }

  async registerJarvisDevice(device) {
    const idx = this.state.jarvisDevices.findIndex((d) => d.id === device.id);
    if (idx === -1) this.state.jarvisDevices.push({ ...device });
    else this.state.jarvisDevices[idx] = { ...device };
    await this._persist();
    return { ...device };
  }

  async appendJarvisActivity(entry) {
    this.state.jarvisActivity.unshift({ ...entry });
    if (this.state.jarvisActivity.length > 500) {
      this.state.jarvisActivity.length = 500;
    }
    await this._persist();
    return { ...entry };
  }

  async listJarvisActivity(limit = 100) {
    return this.state.jarvisActivity.slice(0, Math.max(1, limit)).map((a) => ({ ...a }));
  }
}

export async function createStore(config, dependencies = {}) {
  if (config.storage.backend === "firebase") {
    const { FirestoreStore } = await import("./firebaseStore.js");
    const store = new FirestoreStore(config.firebase, dependencies.firestore);
    await store.init();
    return store;
  }
  const store = new JsonStore(config.dataDir);
  await store.init();
  return store;
}
