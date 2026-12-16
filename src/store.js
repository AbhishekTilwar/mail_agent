import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const MAX_LOGS = 200;

function emptyState() {
  return {
    groups: [],
    schedules: [],
    logs: [],
  };
}

export function normalizeEmail(email) {
  return String(email ?? "").trim().toLowerCase();
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email ?? "").trim());
}

export function dedupeRecipients(items = []) {
  const seen = new Map();
  for (const item of items) {
    const rawEmail = typeof item === "string" ? item : item?.email;
    const name = typeof item === "object" && item?.name ? String(item.name).trim() : "";
    const email = String(rawEmail ?? "").trim();
    if (!isValidEmail(email)) {
      throw new Error(`Invalid email address: "${rawEmail}"`);
    }
    const key = normalizeEmail(email);
    const existing = seen.get(key);
    if (!existing || (!existing.name && name)) {
      seen.set(key, { email, ...(name ? { name } : {}) });
    }
  }
  return Array.from(seen.values());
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

  // --- Groups ---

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

  async upsertGroup({ name, description = "", recipients }) {
    const cleanName = String(name).trim();
    if (!cleanName) throw new Error("Group name is required.");

    const deduped = dedupeRecipients(recipients);
    const now = new Date().toISOString();
    const existing = this.state.groups.find(
      (g) => g.name.toLowerCase() === cleanName.toLowerCase()
    );

    if (existing) {
      existing.name = cleanName;
      existing.description = description ?? existing.description;
      existing.recipients = deduped;
      existing.updatedAt = now;
      await this._persist();
      return { group: { ...existing, recipients: [...existing.recipients] }, created: false };
    }

    const group = {
      id: `grp_${crypto.randomUUID().slice(0, 8)}`,
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      description: String(description ?? "").trim(),
      recipients: deduped,
      createdAt: now,
      updatedAt: now,
    };
    this.state.groups.push(group);
    await this._persist();
    return { group: { ...group, recipients: [...group.recipients] }, created: true };
  }

  async updateGroup(idOrName, { name, description, addRecipients, removeEmails, replaceRecipients }) {
    const needle = String(idOrName ?? "").trim().toLowerCase();
    const group =
      this.state.groups.find(
        (g) => g.id === idOrName || g.name.toLowerCase() === needle
      ) ?? null;
    if (!group) {
      throw new Error(`Group "${idOrName}" not found.`);
    }

    if (name !== undefined) {
      const cleanName = String(name).trim();
      if (!cleanName) throw new Error("Group name cannot be empty.");
      const conflict = this.state.groups.find(
        (g) => g.id !== group.id && g.name.toLowerCase() === cleanName.toLowerCase()
      );
      if (conflict) {
        throw new Error(`Another group named "${cleanName}" already exists.`);
      }
      group.name = cleanName;
      group.nameLower = cleanName.toLowerCase();
    }

    if (description !== undefined) {
      group.description = String(description).trim();
    }

    let nextRecipients = [...group.recipients];
    if (Array.isArray(replaceRecipients)) {
      nextRecipients = dedupeRecipients(replaceRecipients);
    } else {
      if (Array.isArray(addRecipients) && addRecipients.length > 0) {
        nextRecipients = dedupeRecipients([...nextRecipients, ...addRecipients]);
      }
      if (Array.isArray(removeEmails) && removeEmails.length > 0) {
        const removeSet = new Set(removeEmails.map(normalizeEmail));
        nextRecipients = nextRecipients.filter(
          (r) => !removeSet.has(normalizeEmail(r.email))
        );
      }
    }

    group.recipients = nextRecipients;
    group.updatedAt = new Date().toISOString();
    await this._persist();
    return { ...group, recipients: [...group.recipients] };
  }

  async deleteGroup(idOrName) {
    const group = await this.findGroup(idOrName);
    if (!group) return false;
    this.state.groups = this.state.groups.filter((g) => g.id !== group.id);
    await this._persist();
    return true;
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
