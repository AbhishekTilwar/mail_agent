import crypto from "node:crypto";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import {
  contactDedupeKey,
  contactDocId,
  dedupeRecipients,
  isValidEmail,
  mergeGroupUpdate,
  normalizeEmail,
  sanitizeEmailInput,
} from "./store.js";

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
    this.legacyCollection = firebaseConfig.legacyCollection ?? "emailList";
    this.db = firestoreOverride ?? initFirebaseDb(firebaseConfig);
  }

  async init() {
    await this.db.collection(`${this.prefix}groups`).limit(1).get();
  }

  _groupsCol() {
    return this.db.collection(`${this.prefix}groups`);
  }

  _contactsCol() {
    return this.db.collection(`${this.prefix}contacts`);
  }

  _strategiesCol() {
    return this.db.collection(`${this.prefix}strategies`);
  }

  _enrollmentsCol() {
    return this.db.collection(`${this.prefix}enrollments`);
  }

  _schedulesCol() {
    return this.db.collection(`${this.prefix}schedules`);
  }

  _logsCol() {
    return this.db.collection(`${this.prefix}logs`);
  }

  // --- Groups / Categories ---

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

  async upsertGroup({ name, description = "", recipients = [], defaultStrategyId = null }) {
    const cleanName = String(name).trim();
    if (!cleanName) throw new Error("Group name is required.");

    const deduped = dedupeRecipients(recipients);
    const now = new Date().toISOString();
    const existing = await this.findGroup(cleanName);

    if (existing) {
      const prevKeys = new Set((existing.recipients ?? []).map((r) => contactDedupeKey(r)));
      const updated = {
        ...existing,
        name: cleanName,
        nameLower: cleanName.toLowerCase(),
        description: description ?? existing.description,
        recipients: deduped,
        ...(defaultStrategyId !== undefined && defaultStrategyId !== null
          ? { defaultStrategyId }
          : {}),
        updatedAt: now,
      };
      await this._groupsCol().doc(existing.id).set(updated);
      const addedRecipients = deduped.filter((r) => !prevKeys.has(contactDedupeKey(r)));
      return { group: updated, created: false, addedRecipients };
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
    await this._groupsCol().doc(group.id).set(group);
    return { group, created: true, addedRecipients: [...deduped] };
  }

  async updateGroup(idOrName, updates) {
    const group = await this.findGroup(idOrName);
    if (!group) {
      throw new Error(`Group "${idOrName}" not found.`);
    }

    let conflictGroup = null;
    if (updates.name !== undefined) {
      conflictGroup = await this.findGroup(String(updates.name).trim());
    }

    const { updatedGroup } = mergeGroupUpdate(group, updates, (cleanName, id) => {
      if (conflictGroup && conflictGroup.id !== id) {
        throw new Error(`Another group named "${cleanName}" already exists.`);
      }
    });

    await this._groupsCol().doc(group.id).set(updatedGroup);
    return updatedGroup;
  }

  async addContactsToGroup(idOrName, recipients) {
    const group = await this.findGroup(idOrName);
    if (!group) {
      throw new Error(`Group "${idOrName}" not found.`);
    }
    const { updatedGroup, addedRecipients } = mergeGroupUpdate(group, {
      addRecipients: recipients,
    });
    await this._groupsCol().doc(group.id).set(updatedGroup);
    return { group: updatedGroup, addedRecipients };
  }

  async deleteGroup(idOrName) {
    const group = await this.findGroup(idOrName);
    if (!group) return false;
    await this._groupsCol().doc(group.id).delete();
    return true;
  }

  // --- Contacts / Reply Suppression ---

  async getContact(email) {
    const id = contactDocId(email);
    const doc = await this._contactsCol().doc(id).get();
    return doc.exists ? doc.data() : null;
  }

  async listContacts({ repliedOnly = false } = {}) {
    const snap = await this._contactsCol().get();
    const all = snap.docs.map((d) => d.data());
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
    const id = contactDocId(clean);
    const key = normalizeEmail(clean);
    const now = new Date().toISOString();
    const existing = (await this.getContact(clean)) ?? {
      id,
      email: clean,
      emailLower: key,
      name: "",
      totalSent: 0,
      createdAt: now,
    };

    const next = {
      ...existing,
      email: clean,
      emailLower: key,
      replied: Boolean(replied),
      doNotEmail: Boolean(replied),
      repliedAt: replied ? repliedAt ?? now : null,
      replySnippet: replied ? String(snippet ?? "").slice(0, 500) : "",
      replySubject: replied ? String(subject ?? "").slice(0, 200) : "",
      replySource: replied ? source : null,
      updatedAt: now,
    };
    await this._contactsCol().doc(id).set(next);

    let stoppedEnrollments = 0;
    if (replied) {
      const enrSnap = await this._enrollmentsCol()
        .where("emailLower", "==", key)
        .get();
      for (const doc of enrSnap.docs) {
        const enr = doc.data();
        if (enr.status === "active") {
          await this._enrollmentsCol().doc(doc.id).set({
            ...enr,
            status: "replied",
            stoppedReason: `Replied (${source})`,
            updatedAt: now,
          });
          stoppedEnrollments += 1;
        }
      }
    }

    return { contact: next, stoppedEnrollments };
  }

  async recordContactSent(email, { name = "" } = {}) {
    const clean = sanitizeEmailInput(email);
    const id = contactDocId(clean);
    const key = normalizeEmail(clean);
    const now = new Date().toISOString();
    const existing = (await this.getContact(clean)) ?? {
      id,
      email: clean,
      emailLower: key,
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
    await this._contactsCol().doc(id).set(next);
    return next;
  }

  // --- Strategies ---

  async listStrategies() {
    const snap = await this._strategiesCol().orderBy("createdAt", "asc").get();
    return snap.docs.map((doc) => doc.data());
  }

  async findStrategy(idOrName) {
    if (!idOrName) return null;
    const raw = String(idOrName).trim();
    const byId = await this._strategiesCol().doc(raw).get();
    if (byId.exists) return byId.data();

    const byName = await this._strategiesCol()
      .where("nameLower", "==", raw.toLowerCase())
      .limit(1)
      .get();
    if (!byName.empty) return byName.docs[0].data();
    return null;
  }

  async upsertStrategy(data) {
    const cleanName = String(data.name ?? "").trim();
    if (!cleanName) throw new Error("Strategy name is required.");
    const now = new Date().toISOString();
    const existing = await this.findStrategy(data.id || cleanName);

    if (existing) {
      const updated = {
        ...existing,
        ...data,
        id: existing.id,
        name: cleanName,
        nameLower: cleanName.toLowerCase(),
        updatedAt: now,
      };
      await this._strategiesCol().doc(existing.id).set(updated);
      return { strategy: updated, created: false };
    }

    const strategy = {
      id: `str_${crypto.randomUUID().slice(0, 8)}`,
      ...data,
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      createdAt: now,
      updatedAt: now,
    };
    await this._strategiesCol().doc(strategy.id).set(strategy);
    return { strategy, created: true };
  }

  async deleteStrategy(idOrName) {
    const found = await this.findStrategy(idOrName);
    if (!found) return false;
    await this._strategiesCol().doc(found.id).delete();
    return true;
  }

  // --- Enrollments ---

  async listEnrollments({ strategyId, groupId, status, email } = {}) {
    const snap = await this._enrollmentsCol().orderBy("createdAt", "asc").get();
    let list = snap.docs.map((doc) => doc.data());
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
    if (!id) return null;
    const doc = await this._enrollmentsCol().doc(String(id)).get();
    return doc.exists ? doc.data() : null;
  }

  async findEnrollmentByStrategyAndEmail(strategyId, email) {
    const needle = normalizeEmail(email);
    const snap = await this._enrollmentsCol()
      .where("emailLower", "==", needle)
      .get();
    const match = snap.docs
      .map((d) => d.data())
      .find((e) => e.strategyId === strategyId);
    return match ?? null;
  }

  async addEnrollment(data) {
    const now = new Date().toISOString();
    const enrollment = {
      id: `enr_${crypto.randomUUID().slice(0, 8)}`,
      sentHistory: [],
      lastSentAt: null,
      lastError: null,
      ...data,
      emailLower: normalizeEmail(data.email),
      createdAt: now,
      updatedAt: now,
    };
    await this._enrollmentsCol().doc(enrollment.id).set(enrollment);
    return enrollment;
  }

  async updateEnrollment(id, patch) {
    const existing = await this.findEnrollment(id);
    if (!existing) throw new Error(`Enrollment "${id}" not found.`);
    const updated = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await this._enrollmentsCol().doc(id).set(updated);
    return updated;
  }

  // --- Legacy emailList ---

  async listLegacyEmailList() {
    const snap = await this.db.collection(this.legacyCollection).get();
    return snap.docs.map((doc) => {
      const data = doc.data() ?? {};
      const rawEmail = String(data.email ?? "");
      const cleanedEmail = sanitizeEmailInput(rawEmail);
      return {
        id: doc.id,
        name: String(data.name ?? "").trim(),
        rawEmail,
        cleanedEmail,
        valid: isValidEmail(cleanedEmail),
      };
    });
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

  // --- Jarvis assistant (tasks / reminders / devices / activity) ---

  _jarvisTasksCol() { return this.db.collection(`${this.prefix}jarvis_tasks`); }
  _jarvisRemindersCol() { return this.db.collection(`${this.prefix}jarvis_reminders`); }
  _jarvisDevicesCol() { return this.db.collection(`${this.prefix}jarvis_devices`); }
  _jarvisActivityCol() { return this.db.collection(`${this.prefix}jarvis_activity`); }

  async listJarvisTasks() {
    const snap = await this._jarvisTasksCol().orderBy("createdAt", "desc").get();
    return snap.docs.map((doc) => doc.data());
  }

  async upsertJarvisTask(task) {
    await this._jarvisTasksCol().doc(task.id).set(task);
    return { ...task };
  }

  async deleteJarvisTask(id) {
    await this._jarvisTasksCol().doc(id).delete();
    return true;
  }

  async listJarvisReminders() {
    const snap = await this._jarvisRemindersCol().orderBy("createdAt", "desc").get();
    return snap.docs.map((doc) => doc.data());
  }

  async upsertJarvisReminder(reminder) {
    await this._jarvisRemindersCol().doc(reminder.id).set(reminder);
    return { ...reminder };
  }

  async deleteJarvisReminder(id) {
    await this._jarvisRemindersCol().doc(id).delete();
    return true;
  }

  async listJarvisDevices() {
    const snap = await this._jarvisDevicesCol().get();
    return snap.docs.map((doc) => doc.data());
  }

  async registerJarvisDevice(device) {
    await this._jarvisDevicesCol().doc(device.id).set(device);
    return { ...device };
  }

  async appendJarvisActivity(entry) {
    await this._jarvisActivityCol().doc(entry.id).set(entry);
    return { ...entry };
  }

  async listJarvisActivity(limit = 100) {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const snap = await this._jarvisActivityCol().orderBy("at", "desc").limit(safeLimit).get();
    return snap.docs.map((doc) => doc.data());
  }
}
