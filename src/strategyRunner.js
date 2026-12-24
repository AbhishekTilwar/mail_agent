import { isValidEmail, normalizeEmail, sanitizeEmailInput } from "./store.js";

export function parseDelayToMinutes(delay) {
  if (typeof delay === "number" && Number.isFinite(delay) && delay >= 0) {
    return Math.round(delay);
  }
  const raw = String(delay ?? "immediate").trim().toLowerCase();
  if (!raw || raw === "immediate" || raw === "now" || raw === "0") {
    return 0;
  }

  const match = raw.match(
    /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mon|month|months)$/
  );
  if (!match) {
    throw new Error(
      `Invalid delay "${delay}". Examples: "immediate", "30m", "2h", "2d", "1w", "1 month".`
    );
  }

  const amount = Number.parseFloat(match[1]);
  const unit = match[2];

  if (["m", "min", "mins", "minute", "minutes"].includes(unit)) {
    return Math.round(amount);
  }
  if (["h", "hr", "hrs", "hour", "hours"].includes(unit)) {
    return Math.round(amount * 60);
  }
  if (["d", "day", "days"].includes(unit)) {
    return Math.round(amount * 24 * 60);
  }
  if (["w", "wk", "wks", "week", "weeks"].includes(unit)) {
    return Math.round(amount * 7 * 24 * 60);
  }
  if (["mo", "mon", "month", "months"].includes(unit)) {
    return Math.round(amount * 30 * 24 * 60);
  }
  return 0;
}

export class StrategyRunner {
  constructor(config, store, mailer, generator) {
    this.config = config;
    this.store = store;
    this.mailer = mailer;
    this.generator = generator;
    this._interval = null;
    this._processing = false;
    this._lastReplyCheckAt = 0;
  }

  start() {
    this.stop();
    this._interval = setInterval(() => {
      this.processDueEnrollments().catch((err) => {
        console.error("[strategy] Tick failed:", err);
      });
    }, 60_000);
    this._interval.unref?.();
  }

  stop() {
    if (this._interval) {
      clearInterval(this._interval);
      this._interval = null;
    }
  }

  async createStrategy({
    name,
    description = "",
    group,
    useAi = true,
    aiContext = "",
    stopOnReply = true,
    delayFrom,
    steps,
    enrollExisting = true,
  }) {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error("Strategy must include at least 1 step.");
    }

    const normalizedSteps = steps.map((step, index) => {
      const delayInput = step.delay ?? step.delayLabel ?? (step.delayMinutes !== undefined ? step.delayMinutes : index === 0 ? "immediate" : "2d");
      const delayMinutes =
        step.delayMinutes !== undefined
          ? Number(step.delayMinutes)
          : parseDelayToMinutes(delayInput);
      return {
        stepIndex: index,
        delayMinutes,
        delayLabel: String(step.delayLabel ?? step.delay ?? `${delayMinutes}m`),
        subjectTemplate: step.subjectTemplate ?? step.subject ?? "",
        bodyTemplate: step.bodyTemplate ?? step.text ?? "",
        htmlTemplate: step.htmlTemplate ?? step.html ?? "",
        aiPrompt: step.aiPrompt ?? step.goal ?? "",
      };
    });

    // Auto-detect cumulative ("0, 2d, 1w, 1mo") vs per-step ("0, 2d, 2d") delays
    let resolvedDelayFrom = delayFrom;
    if (!resolvedDelayFrom) {
      let nonDecreasing = true;
      for (let i = 1; i < normalizedSteps.length; i++) {
        if (normalizedSteps[i].delayMinutes < normalizedSteps[i - 1].delayMinutes) {
          nonDecreasing = false;
          break;
        }
      }
      resolvedDelayFrom = nonDecreasing ? "enrollment" : "previous";
    }

    let linkedGroup = null;
    if (group) {
      linkedGroup = await this.store.findGroup(group);
      if (!linkedGroup) {
        throw new Error(`Group "${group}" not found.`);
      }
    }

    const { strategy, created } = await this.store.upsertStrategy({
      name,
      description,
      useAi: Boolean(useAi),
      aiContext: String(aiContext ?? "").trim(),
      stopOnReply: Boolean(stopOnReply),
      delayFrom: resolvedDelayFrom,
      steps: normalizedSteps,
      groupIds: linkedGroup ? [linkedGroup.id] : [],
    });

    let enrollmentSummary = null;
    if (linkedGroup) {
      await this.store.updateGroup(linkedGroup.id, { defaultStrategyId: strategy.id });
      if (enrollExisting && linkedGroup.recipients?.length > 0) {
        enrollmentSummary = await this.enrollContacts({
          strategyIdOrName: strategy.id,
          group: linkedGroup,
          contacts: linkedGroup.recipients,
        });
      }
    }

    return { strategy, created, linkedGroup: linkedGroup?.name ?? null, enrollmentSummary };
  }

  async attachStrategyToGroup({ strategy, group, enrollExisting = true }) {
    const foundStrategy = await this.store.findStrategy(strategy);
    if (!foundStrategy) throw new Error(`Strategy "${strategy}" not found.`);

    const foundGroup = await this.store.findGroup(group);
    if (!foundGroup) throw new Error(`Group "${group}" not found.`);

    const groupIds = Array.from(new Set([...(foundGroup.id ? [foundGroup.id] : []), ...(foundStrategy.groupIds ?? [])]));
    await this.store.upsertStrategy({ ...foundStrategy, groupIds });
    await this.store.updateGroup(foundGroup.id, { defaultStrategyId: foundStrategy.id });

    let enrollmentSummary = null;
    if (enrollExisting && foundGroup.recipients?.length > 0) {
      enrollmentSummary = await this.enrollContacts({
        strategyIdOrName: foundStrategy.id,
        group: foundGroup,
        contacts: foundGroup.recipients,
      });
    }

    return {
      strategy: foundStrategy.name,
      group: foundGroup.name,
      enrollmentSummary,
    };
  }

  async enrollContacts({ strategyIdOrName, group = null, contacts = [], reEnroll = false }) {
    const strategy = await this.store.findStrategy(strategyIdOrName);
    if (!strategy) {
      throw new Error(`Strategy "${strategyIdOrName}" not found.`);
    }
    if (!strategy.steps?.length) {
      throw new Error(`Strategy "${strategy.name}" has no steps.`);
    }

    const firstStep = strategy.steps[0];
    const enrolled = [];
    const skippedReplied = [];
    const skippedNoEmail = [];
    const alreadyEnrolled = [];
    let hasImmediate = false;

    for (const contact of contacts) {
      const rawEmail = typeof contact === "string" ? contact : contact?.email ?? "";
      const email = sanitizeEmailInput(rawEmail);
      const name = typeof contact === "object" ? contact?.name ?? "" : "";
      const company = typeof contact === "object" ? contact?.company ?? "" : "";

      if (!email || !isValidEmail(email)) {
        skippedNoEmail.push({
          ...(name ? { name } : {}),
          ...(company ? { company } : {}),
          ...(typeof contact === "object" && contact?.linkedinUrl
            ? { linkedinUrl: contact.linkedinUrl }
            : {}),
          ...(typeof contact === "object" && contact?.phone ? { phone: contact.phone } : {}),
          ...(typeof contact === "object" && contact?.otherContact
            ? { otherContact: contact.otherContact }
            : {}),
        });
        continue;
      }

      const contactRecord = await this.store.getContact(email);
      if (strategy.stopOnReply !== false && contactRecord && (contactRecord.replied || contactRecord.doNotEmail)) {
        skippedReplied.push(email);
        continue;
      }

      const existing = await this.store.findEnrollmentByStrategyAndEmail(strategy.id, email);
      if (existing && !reEnroll) {
        alreadyEnrolled.push(email);
        continue;
      }

      const now = Date.now();
      const nextSendAt = new Date(now + (firstStep.delayMinutes ?? 0) * 60_000).toISOString();
      if ((firstStep.delayMinutes ?? 0) === 0) {
        hasImmediate = true;
      }

      const record = existing
        ? await this.store.updateEnrollment(existing.id, {
            groupId: group?.id ?? existing.groupId ?? null,
            groupName: group?.name ?? existing.groupName ?? "",
            name: name || existing.name || "",
            company: company || existing.company || "",
            status: "active",
            currentStepIndex: 0,
            nextSendAt,
            sentHistory: [],
            lastError: null,
          })
        : await this.store.addEnrollment({
            strategyId: strategy.id,
            strategyName: strategy.name,
            groupId: group?.id ?? null,
            groupName: group?.name ?? "",
            email,
            emailLower: normalizeEmail(email),
            name,
            company,
            status: "active",
            currentStepIndex: 0,
            nextSendAt,
          });

      enrolled.push({ id: record.id, email: record.email, nextSendAt: record.nextSendAt });
    }

    let immediateDispatch = null;
    if (hasImmediate && enrolled.length > 0) {
      immediateDispatch = await this.processDueEnrollments({ forceReplyCheck: false });
    }

    return {
      strategyId: strategy.id,
      strategyName: strategy.name,
      enrolledCount: enrolled.length,
      enrolled,
      skippedReplied,
      ...(skippedNoEmail.length ? { skippedNoEmail } : {}),
      alreadyEnrolled,
      ...(immediateDispatch ? { immediateDispatch } : {}),
    };
  }

  async enrollNewGroupMembers(group, addedRecipients = []) {
    if (!group?.defaultStrategyId || !addedRecipients.length) {
      return null;
    }
    const strategy = await this.store.findStrategy(group.defaultStrategyId);
    if (!strategy) return null;
    return this.enrollContacts({
      strategyIdOrName: strategy.id,
      group,
      contacts: addedRecipients,
    });
  }

  async checkRepliesForActiveEnrollments({ force = false } = {}) {
    const active = await this.store.listEnrollments({ status: "active" });
    if (active.length === 0) {
      return { checked: true, checkedCount: 0, repliesFound: 0, replies: [] };
    }

    const minIntervalMs = (this.config.keepAlive?.replyCheckMinutes ?? 5) * 60_000;
    if (!force && Date.now() - this._lastReplyCheckAt < minIntervalMs) {
      return { checked: false, reason: "throttled", replies: [] };
    }

    this._lastReplyCheckAt = Date.now();
    const emails = active.map((e) => e.email);
    return this.mailer.checkReplies({ emails });
  }

  async processDueEnrollments({ forceReplyCheck = false } = {}) {
    if (this._processing) {
      return { skipped: true, reason: "Already processing" };
    }
    this._processing = true;

    try {
      let replyCheck = null;
      if (this.config.mail?.replyCheckUrl) {
        try {
          replyCheck = await this.checkRepliesForActiveEnrollments({ force: forceReplyCheck });
        } catch (err) {
          console.warn("[strategy] Reply check warning:", err.message);
        }
      }

      const active = await this.store.listEnrollments({ status: "active" });
      const now = Date.now();
      const processed = [];

      for (const enr of active) {
        if (!enr.nextSendAt || new Date(enr.nextSendAt).getTime() > now) {
          continue;
        }

        const strategy = await this.store.findStrategy(enr.strategyId);
        if (!strategy || !strategy.steps?.length) {
          await this.store.updateEnrollment(enr.id, {
            status: "stopped",
            lastError: "Strategy not found or has no steps.",
          });
          continue;
        }

        const contact = await this.store.getContact(enr.email);
        if (strategy.stopOnReply !== false && contact && (contact.replied || contact.doNotEmail)) {
          await this.store.updateEnrollment(enr.id, {
            status: "replied",
            stoppedReason: "Recipient replied / doNotEmail",
          });
          processed.push({ id: enr.id, email: enr.email, status: "stopped_replied" });
          continue;
        }

        const step = strategy.steps[enr.currentStepIndex];
        if (!step) {
          await this.store.updateEnrollment(enr.id, {
            status: "completed",
            nextSendAt: null,
          });
          continue;
        }

        try {
          const generated = await this.generator.generateStepEmail({
            recipient: {
              email: enr.email,
              name: enr.name,
              company: enr.company,
            },
            categoryName: enr.groupName || "",
            strategy,
            step,
            stepIndex: enr.currentStepIndex,
            sentHistory: enr.sentHistory ?? [],
          });

          const sent = await this.mailer.sendEmail({
            to: [{ email: enr.email, ...(enr.name ? { name: enr.name } : {}) }],
            subject: generated.subject,
            text: generated.text,
            ...(generated.html ? { html: generated.html } : {}),
            enrollmentId: enr.id,
          });

          const nextHistory = [
            ...(enr.sentHistory ?? []),
            {
              stepIndex: enr.currentStepIndex,
              delayLabel: step.delayLabel,
              subject: generated.subject,
              bodyPreview: String(generated.text ?? "").slice(0, 240),
              generatedBy: generated.generatedBy,
              sentAt: new Date().toISOString(),
              messageId: sent.results?.[0]?.messageId ?? null,
            },
          ];

          const nextStepIndex = enr.currentStepIndex + 1;
          const nextStep = strategy.steps[nextStepIndex];
          if (!nextStep) {
            await this.store.updateEnrollment(enr.id, {
              sentHistory: nextHistory,
              lastSentAt: new Date().toISOString(),
              lastError: null,
              currentStepIndex: nextStepIndex,
              status: "completed",
              nextSendAt: null,
            });
          } else {
            const baseTimeMs =
              strategy.delayFrom === "previous"
                ? Date.now()
                : new Date(enr.createdAt || Date.now()).getTime();
            const targetMs = Math.max(
              Date.now() + 60_000,
              baseTimeMs + (nextStep.delayMinutes ?? 0) * 60_000
            );
            await this.store.updateEnrollment(enr.id, {
              sentHistory: nextHistory,
              lastSentAt: new Date().toISOString(),
              lastError: null,
              currentStepIndex: nextStepIndex,
              nextSendAt: new Date(targetMs).toISOString(),
            });
          }

          processed.push({
            id: enr.id,
            email: enr.email,
            stepIndex: enr.currentStepIndex,
            status: "sent",
            generatedBy: generated.generatedBy,
          });
        } catch (err) {
          await this.store.updateEnrollment(enr.id, {
            lastError: err.message,
          });
          processed.push({
            id: enr.id,
            email: enr.email,
            stepIndex: enr.currentStepIndex,
            status: "failed",
            error: err.message,
          });
        }
      }

      return { replyCheck, processedCount: processed.length, processed };
    } finally {
      this._processing = false;
    }
  }
}
