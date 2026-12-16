import crypto from "node:crypto";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { dedupeRecipients, normalizeEmail } from "./store.js";

function parseServiceAccount(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    return JSON.parse(decoded);
  }
}

function initFirebaseDb(firebaseConfig) {
  let app = getApps().find((a) => a.name === "mailing-mcp");
  if (!app) {
    const serviceAccount = parseServiceAccount(firebaseConfig.serviceAccountJson);
    if (serviceAccount) {
      app = initializeApp({ credential: cert(serviceAccount) }, "mailing-mcp");
    } else if (
      firebaseConfig.projectId &&
      firebaseConfig.clientEmail &&
      firebaseConfig.privateKey
    ) {
      app = initializeApp(
        {
          credential: cert({
            projectId: firebaseConfig.projectId,
            clientEmail: firebaseConfig.clientEmail,
            privateKey: firebaseConfig.privateKey,
          }),
        },
        "mailing-mcp"
      );
    } else {
      app = initializeApp({}, "mailing-mcp");
    }
  }

  const db = getFirestore(app);
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // Ignore if settings were already applied in this process
  }
  return db;
}

export class FirestoreStore {
  constructor(firebaseConfig = {}, firestoreOverride = null) {
    this.backend = "firebase";
    this.firebaseConfig = firebaseConfig;
    this.prefix = firebaseConfig.collectionPrefix ?? "mailing_";
    this.db = firestoreOverride ?? initFirebaseDb(firebaseConfig);
  }

  async init() {
    // Verify Firestore connectivity on startup
    await this.db.collection(`${this.prefix}groups`).limit(1).get();
  }

  _groupsCol() {
    return this.db.collection(`${this.prefix}groups`);
  }

  _schedulesCol() {
    return this.db.collection(`${this.prefix}schedules`);
  }

  _logsCol() {
    return this.db.collection(`${this.prefix}logs`);
  }

  // --- Groups ---

  async listGroups() {
    const snap = await this._groupsCol().orderBy("createdAt", "asc").get();
    return snap.docs.map((doc) => doc.data());
  }

  async findGroup(idOrName) {
    if (!idOrName) return null;
    const raw = String(idOrName).trim();
    const byId = await this._groupsCol().doc(raw).get();
    if (byId.exists) return byId.data();

    const byName = await this._groupsCol()
      .where("nameLower", "==", raw.toLowerCase())
      .limit(1)
      .get();
    if (!byName.empty) return byName.docs[0].data();

    return null;
  }

  async upsertGroup({ name, description = "", recipients }) {
    const cleanName = String(name).trim();
    if (!cleanName) throw new Error("Group name is required.");

    const deduped = dedupeRecipients(recipients);
    const now = new Date().toISOString();
    const existing = await this.findGroup(cleanName);

    if (existing) {
      const updated = {
        ...existing,
        name: cleanName,
        nameLower: cleanName.toLowerCase(),
        description: description ?? existing.description,
        recipients: deduped,
        updatedAt: now,
      };
      await this._groupsCol().doc(existing.id).set(updated);
      return { group: updated, created: false };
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
    await this._groupsCol().doc(group.id).set(group);
    return { group, created: true };
  }

  async updateGroup(
    idOrName,
    { name, description, addRecipients, removeEmails, replaceRecipients }
  ) {
    const group = await this.findGroup(idOrName);
    if (!group) {
      throw new Error(`Group "${idOrName}" not found.`);
    }

    const next = { ...group };

    if (name !== undefined) {
      const cleanName = String(name).trim();
      if (!cleanName) throw new Error("Group name cannot be empty.");
      const conflict = await this.findGroup(cleanName);
      if (conflict && conflict.id !== group.id) {
        throw new Error(`Another group named "${cleanName}" already exists.`);
      }
      next.name = cleanName;
      next.nameLower = cleanName.toLowerCase();
    }

    if (description !== undefined) {
      next.description = String(description).trim();
    }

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
          (r) => !removeSet.has(normalizeEmail(r.email))
        );
      }
    }

    next.recipients = nextRecipients;
    next.updatedAt = new Date().toISOString();
    await this._groupsCol().doc(group.id).set(next);
    return next;
  }

  async deleteGroup(idOrName) {
    const group = await this.findGroup(idOrName);
    if (!group) return false;
    await this._groupsCol().doc(group.id).delete();
    return true;
  }

  // --- Schedules ---

  async listSchedules() {
    const snap = await this._schedulesCol().orderBy("createdAt", "asc").get();
    return snap.docs.map((doc) => doc.data());
  }

  async findSchedule(id) {
    if (!id) return null;
    const doc = await this._schedulesCol().doc(String(id)).get();
    return doc.exists ? doc.data() : null;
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
    await this._schedulesCol().doc(schedule.id).set(schedule);
    return schedule;
  }

  async updateSchedule(id, patch) {
    const existing = await this.findSchedule(id);
    if (!existing) {
      throw new Error(`Schedule "${id}" not found.`);
    }
    const updated = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await this._schedulesCol().doc(id).set(updated);
    return updated;
  }

  async deleteSchedule(id) {
    const existing = await this.findSchedule(id);
    if (!existing) return false;
    await this._schedulesCol().doc(id).delete();
    return true;
  }

  // --- Logs ---

  async listLogs(limit = 30) {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const snap = await this._logsCol()
      .orderBy("sentAt", "desc")
      .limit(safeLimit)
      .get();
    return snap.docs.map((doc) => doc.data());
  }

  async appendLog(entry) {
    const record = {
      id: `log_${crypto.randomUUID().slice(0, 8)}`,
      sentAt: new Date().toISOString(),
      ...entry,
    };
    await this._logsCol().doc(record.id).set(record);
    return record;
  }
}
