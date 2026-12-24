import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { contactDedupeKey, sanitizeEmailInput } from "./store.js";

const RecipientInput = z.union([
  z.string().email(),
  z.object({
    email: z.string().email(),
    name: z.string().optional(),
    company: z.string().optional(),
    role: z.string().optional(),
    linkedinUrl: z.string().optional(),
    phone: z.string().optional(),
    website: z.string().optional(),
    otherContact: z.string().optional(),
    notes: z.string().optional(),
    tags: z.array(z.string()).optional(),
  }),
]);

const GroupContactInput = z.union([
  z.string().email(),
  z
    .object({
      email: z.string().email().optional().describe("Email address (optional if saving LinkedIn/phone/other contact)."),
      name: z.string().optional().describe("Contact's full name."),
      company: z.string().optional().describe("Company or organization name."),
      role: z.string().optional().describe("Job title or role (e.g. 'Technical Recruiter', 'HR Manager')."),
      linkedinUrl: z.string().optional().describe("LinkedIn profile URL for outreach when email is unavailable or as backup."),
      phone: z.string().optional().describe("Phone or WhatsApp number."),
      website: z.string().optional().describe("Company or personal website URL."),
      otherContact: z.string().optional().describe("Any other contact handle/link (e.g. X/Twitter, Telegram, portfolio)."),
      notes: z.string().optional().describe("Free-form notes about this contact."),
      tags: z.array(z.string()).optional().describe("Optional tags (e.g. ['hiring', 'no-email'])."),
    })
    .refine(
      (c) =>
        Boolean(
          c.email || c.linkedinUrl || c.phone || c.website || c.otherContact || c.name
        ),
      {
        message:
          "Each contact must include at least one of: email, linkedinUrl, phone, website, otherContact, or name.",
      }
    ),
]);

function ok(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function fail(err) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ],
  };
}

export function createMcpServer({ config, store, mailer, scheduler, strategyRunner }) {
  const server = new McpServer({
    name: "mailing-mcp",
    version: "1.1.0",
  });

  // 1. Verify mail configuration
  server.registerTool(
    "verify_smtp",
    {
      title: "Verify Mail Configuration",
      description:
        "Verify the active mail connection (Brevo/Resend/Webhook HTTPS API or Nodemailer SMTP) and optionally send a quick test email to verify delivery.",
      inputSchema: {
        testRecipient: z
          .string()
          .email()
          .optional()
          .describe("Optional email address to send a test email to."),
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
    async ({ testRecipient }) => {
      try {
        const status = await mailer.verifyConnection();
        if (testRecipient) {
          const sent = await mailer.sendEmail({
            to: testRecipient,
            subject: "Mailing MCP - Delivery Test",
            text: `Your Mailing MCP server (${status.provider}) is working properly.`,
          });
          return ok({ verified: true, mail: status, testEmail: sent });
        }
        return ok({ verified: true, mail: status });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 2. Send email immediately
  server.registerTool(
    "send_email",
    {
      title: "Send Email",
      description:
        "Send an email immediately to one or more individuals ('to') and/or saved category groups ('groupIds' or 'groupNames'). Automatically skips contacts who have replied unless overrideReplied is true.",
      inputSchema: {
        to: z
          .union([RecipientInput, z.array(RecipientInput)])
          .optional()
          .describe("Recipient email address(es), e.g. 'alice@example.com' or [{ email, name }]."),
        groupIds: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("One or more saved group/category IDs to send to."),
        groupNames: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("One or more saved group/category names to send to (e.g. 'HR', 'Leads')."),
        cc: z
          .union([z.string().email(), z.array(z.string().email())])
          .optional()
          .describe("Optional CC email address(es)."),
        bcc: z
          .union([z.string().email(), z.array(z.string().email())])
          .optional()
          .describe("Optional BCC email address(es)."),
        replyTo: z.string().email().optional().describe("Optional Reply-To email address."),
        subject: z.string().min(1).describe("Email subject line."),
        text: z.string().optional().describe("Plain-text email body."),
        html: z.string().optional().describe("HTML email body."),
        sendMode: z
          .enum(["to", "bcc", "individual"])
          .optional()
          .default("to")
          .describe(
            "'to': send one email with all recipients in To; 'bcc': hide recipients from each other via BCC; 'individual': send a separate email to each recipient."
          ),
        overrideReplied: z
          .boolean()
          .optional()
          .default(false)
          .describe("Set true to send even if the recipient previously replied/opted out."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const result = await mailer.sendEmail(args);
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 3. Create or upsert recipient group/category
  server.registerTool(
    "create_group",
    {
      title: "Create Category / Group",
      description:
        "Create (or replace if the same name exists) a category/group of contacts (e.g. 'HR', 'Leads'). Contacts can include email, linkedinUrl, phone, role, company, website, otherContact, notes, and tags — email is optional so you can save LinkedIn-only HRs for later outreach. Optionally attach a follow-up strategy.",
      inputSchema: {
        name: z.string().min(1).describe("Category/group name, e.g. 'HR' or 'Leads'."),
        description: z.string().optional().describe("Optional description of this category."),
        recipients: z
          .array(GroupContactInput)
          .optional()
          .default([])
          .describe("Optional initial list of contacts (email is optional if linkedinUrl/phone/otherContact/name is provided)."),
        strategy: z
          .string()
          .optional()
          .describe("Optional strategy ID or name to attach to this category."),
      },
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
      },
    },
    async ({ name, description, recipients, strategy }) => {
      try {
        let defaultStrategyId = null;
        if (strategy) {
          const found = await store.findStrategy(strategy);
          if (!found) return fail(new Error(`Strategy "${strategy}" not found.`));
          defaultStrategyId = found.id;
        }
        const result = await store.upsertGroup({
          name,
          description,
          recipients,
          ...(defaultStrategyId ? { defaultStrategyId } : {}),
        });
        let enrollmentSummary = null;
        if (strategyRunner && result.group.defaultStrategyId && result.addedRecipients?.length) {
          enrollmentSummary = await strategyRunner.enrollNewGroupMembers(
            result.group,
            result.addedRecipients
          );
        }
        return ok({ ...result, ...(enrollmentSummary ? { enrollmentSummary } : {}) });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 4. Add contacts to a group/category (auto-creates if requested + auto-enrolls in strategy)
  server.registerTool(
    "add_contacts_to_group",
    {
      title: "Add Contacts to Category",
      description:
        "Add one or more people ({ email, name, company, role, linkedinUrl, phone, website, otherContact, notes, tags }) to a category/group (e.g. 'HR', 'Leads'). Email is optional — contacts with only a LinkedIn URL or other contact info are saved in the group for later outreach and automatically skipped by email strategies. Creates the category if missing and auto-enrolls contacts with emails into the category's follow-up strategy.",
      inputSchema: {
        group: z.string().min(1).describe("Category/group ID or name (e.g. 'HR', 'Leads')."),
        contacts: z
          .array(GroupContactInput)
          .min(1)
          .describe("Contacts to add (email string or object with email/linkedinUrl/phone/otherContact/name/company/role/notes/tags)."),
        createIfMissing: z
          .boolean()
          .optional()
          .default(true)
          .describe("Create the group automatically if it does not exist yet (default true)."),
      },
      annotations: {
        readOnlyHint: false,
      },
    },
    async ({ group, contacts, createIfMissing }) => {
      try {
        const existing = await store.findGroup(group);
        let targetGroup;
        let addedRecipients;

        if (!existing) {
          if (!createIfMissing) {
            return fail(new Error(`Group "${group}" not found.`));
          }
          const created = await store.upsertGroup({
            name: group,
            recipients: contacts,
          });
          targetGroup = created.group;
          addedRecipients = created.addedRecipients;
        } else {
          const added = await store.addContactsToGroup(existing.id, contacts);
          targetGroup = added.group;
          addedRecipients = added.addedRecipients;
        }

        let enrollmentSummary = null;
        if (strategyRunner && targetGroup.defaultStrategyId && addedRecipients.length > 0) {
          enrollmentSummary = await strategyRunner.enrollNewGroupMembers(
            targetGroup,
            addedRecipients
          );
        }

        return ok({
          group: targetGroup,
          addedCount: addedRecipients.length,
          addedRecipients,
          ...(enrollmentSummary ? { enrollmentSummary } : {}),
        });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 5. List groups
  server.registerTool(
    "list_groups",
    {
      title: "List Categories / Groups",
      description: "List all saved categories/groups, their members, and attached follow-up strategy.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
      },
    },
    async () => {
      try {
        const groups = await store.listGroups();
        return ok({ count: groups.length, groups });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 6. Update group
  server.registerTool(
    "update_group",
    {
      title: "Update Category / Group",
      description:
        "Update a saved category/group: rename it, change description, add/remove/replace members (with email, linkedinUrl, phone, or other contact info), or attach a strategy. Newly added members with emails auto-enroll in the group's strategy.",
      inputSchema: {
        group: z.string().min(1).describe("Group ID or group name to update."),
        name: z.string().optional().describe("New group name."),
        description: z.string().optional().describe("New group description."),
        addRecipients: z
          .array(GroupContactInput)
          .optional()
          .describe("Contacts to add to the group (email optional if linkedinUrl/phone/otherContact/name provided)."),
        removeEmails: z
          .array(z.string().email())
          .optional()
          .describe("Email addresses to remove from the group."),
        removeLinkedinUrls: z
          .array(z.string())
          .optional()
          .describe("LinkedIn profile URLs to remove from the group."),
        replaceRecipients: z
          .array(GroupContactInput)
          .optional()
          .describe("Replace all existing members with this list."),
        defaultStrategyId: z
          .string()
          .nullable()
          .optional()
          .describe("Attach or clear a default follow-up strategy ID."),
      },
      annotations: {
        readOnlyHint: false,
      },
    },
    async ({ group, ...updates }) => {
      try {
        const existing = await store.findGroup(group);
        if (!existing) return fail(new Error(`Group "${group}" not found.`));
        const prevKeys = new Set((existing.recipients ?? []).map((r) => contactDedupeKey(r)));
        const updated = await store.updateGroup(group, updates);
        const added = (updated.recipients ?? []).filter(
          (r) => !prevKeys.has(contactDedupeKey(r))
        );
        let enrollmentSummary = null;
        if (strategyRunner && updated.defaultStrategyId && added.length > 0) {
          enrollmentSummary = await strategyRunner.enrollNewGroupMembers(updated, added);
        }
        return ok({ group: updated, ...(enrollmentSummary ? { enrollmentSummary } : {}) });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 7. Delete group
  server.registerTool(
    "delete_group",
    {
      title: "Delete Category / Group",
      description: "Delete a saved category/group by ID or name.",
      inputSchema: {
        group: z.string().min(1).describe("Group ID or name to delete."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ group }) => {
      try {
        const deleted = await store.deleteGroup(group);
        if (!deleted) {
          return fail(new Error(`Group "${group}" not found.`));
        }
        return ok({ deleted: true, group });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 8. List legacy emailList collection in Firebase
  server.registerTool(
    "list_legacy_email_list",
    {
      title: "List Legacy Firebase emailList",
      description:
        "Inspect existing contacts in the legacy Firestore 'emailList' collection so you can review or import them into categories like 'HR' or 'Leads'.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
      },
    },
    async () => {
      try {
        const contacts = await store.listLegacyEmailList();
        return ok({ count: contacts.length, contacts });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 9. Import legacy emailList into a category/group
  server.registerTool(
    "import_legacy_email_list",
    {
      title: "Import Legacy emailList to Category",
      description:
        "Import all or selected contacts from the legacy Firestore 'emailList' collection into a category/group (creating it if needed) and auto-enrolling them if the category has a strategy.",
      inputSchema: {
        targetGroup: z
          .string()
          .min(1)
          .describe("Target category/group name or ID (e.g. 'HR' or 'Leads')."),
        docIds: z
          .array(z.string())
          .optional()
          .describe("Optional specific Firestore document IDs from emailList to import. Omit to import all."),
        emails: z
          .array(z.string())
          .optional()
          .describe("Optional specific email addresses from emailList to import."),
      },
      annotations: {
        readOnlyHint: false,
      },
    },
    async ({ targetGroup, docIds, emails }) => {
      try {
        const legacy = await store.listLegacyEmailList();
        const idSet = docIds?.length ? new Set(docIds) : null;
        const emailSet = emails?.length
          ? new Set(emails.map((e) => sanitizeEmailInput(e).toLowerCase()))
          : null;

        const selected = legacy.filter((item) => {
          if (idSet && !idSet.has(item.id)) return false;
          if (emailSet && !emailSet.has(item.cleanedEmail.toLowerCase())) return false;
          return true;
        });

        const validContacts = [];
        const skippedInvalid = [];
        for (const item of selected) {
          if (!item.valid) {
            skippedInvalid.push({ id: item.id, name: item.name, rawEmail: item.rawEmail });
            continue;
          }
          validContacts.push({
            email: item.cleanedEmail,
            ...(item.name ? { name: item.name } : {}),
          });
        }

        if (validContacts.length === 0) {
          return ok({ importedCount: 0, skippedInvalid, message: "No valid contacts matched." });
        }

        const existingGroup = await store.findGroup(targetGroup);
        let groupResult;
        if (!existingGroup) {
          const created = await store.upsertGroup({
            name: targetGroup,
            recipients: validContacts,
          });
          groupResult = { group: created.group, addedRecipients: created.addedRecipients };
        } else {
          groupResult = await store.addContactsToGroup(existingGroup.id, validContacts);
        }

        let enrollmentSummary = null;
        if (
          strategyRunner &&
          groupResult.group.defaultStrategyId &&
          groupResult.addedRecipients.length > 0
        ) {
          enrollmentSummary = await strategyRunner.enrollNewGroupMembers(
            groupResult.group,
            groupResult.addedRecipients
          );
        }

        return ok({
          group: groupResult.group.name,
          importedCount: groupResult.addedRecipients.length,
          skippedInvalid,
          ...(enrollmentSummary ? { enrollmentSummary } : {}),
        });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 10. Create follow-up strategy
  server.registerTool(
    "create_strategy",
    {
      title: "Create Follow-Up Strategy",
      description:
        "Create a multi-step follow-up email strategy (e.g. immediate, 2 days, 1 week, 1 month). Can attach to a category so existing and newly added contacts automatically receive distinct follow-ups (powered by Groq/Grok LLM if configured, or templates) and stop if they reply.",
      inputSchema: {
        name: z.string().min(1).describe("Strategy name, e.g. 'HR Outreach Sequence'."),
        description: z.string().optional(),
        group: z
          .string()
          .optional()
          .describe("Optional category/group name or ID to attach this strategy to."),
        useAi: z
          .boolean()
          .optional()
          .default(true)
          .describe("Use Groq/Grok LLM (if configured) to write unique follow-ups per step."),
        aiContext: z
          .string()
          .optional()
          .describe("Overall goal, product pitch, or instructions for the LLM."),
        stopOnReply: z
          .boolean()
          .optional()
          .default(true)
          .describe("Automatically stop sending follow-ups when a recipient replies (default true)."),
        enrollExisting: z
          .boolean()
          .optional()
          .default(true)
          .describe("Enroll existing members of 'group' right away (default true)."),
        steps: z
          .array(
            z.object({
              delay: z
                .union([z.string(), z.number()])
                .describe("When to send: e.g. 'immediate', '2d', '1w', '1 month', '48h'."),
              subjectTemplate: z
                .string()
                .optional()
                .describe("Optional subject template (supports {{name}}, {{firstName}}, {{category}})."),
              bodyTemplate: z
                .string()
                .optional()
                .describe("Optional plain-text body template (fallback if AI is unavailable)."),
              aiPrompt: z
                .string()
                .optional()
                .describe("Goal/angle for this step so each follow-up reads differently."),
            })
          )
          .min(1)
          .describe("Ordered list of follow-up steps."),
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const result = await strategyRunner.createStrategy(args);
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 11. List strategies
  server.registerTool(
    "list_strategies",
    {
      title: "List Follow-Up Strategies",
      description: "List all saved follow-up email strategies and their steps.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
      },
    },
    async () => {
      try {
        const strategies = await store.listStrategies();
        return ok({
          llmConfigured: Boolean(config.llm?.apiKey),
          llmProvider: config.llm?.provider ?? null,
          count: strategies.length,
          strategies,
        });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 12. Attach/enroll group in a strategy
  server.registerTool(
    "enroll_group_in_strategy",
    {
      title: "Enroll Category in Strategy",
      description:
        "Attach an existing follow-up strategy to a category/group and enroll its members (future contacts added to the group will also auto-enroll).",
      inputSchema: {
        strategy: z.string().min(1).describe("Strategy ID or name."),
        group: z.string().min(1).describe("Category/group ID or name."),
        enrollExisting: z.boolean().optional().default(true),
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const result = await strategyRunner.attachStrategyToGroup(args);
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 13. List enrollments
  server.registerTool(
    "list_enrollments",
    {
      title: "List Strategy Enrollments",
      description:
        "View per-contact follow-up progress, next scheduled follow-up time, and sent history.",
      inputSchema: {
        status: z
          .enum(["all", "active", "replied", "completed", "paused", "stopped"])
          .optional()
          .default("all"),
        groupId: z.string().optional(),
        strategyId: z.string().optional(),
        email: z.string().optional(),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ status, groupId, strategyId, email }) => {
      try {
        const enrollments = await store.listEnrollments({
          ...(status !== "all" ? { status } : {}),
          ...(groupId ? { groupId } : {}),
          ...(strategyId ? { strategyId } : {}),
          ...(email ? { email } : {}),
        });
        return ok({ count: enrollments.length, enrollments });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 14. Update enrollment (pause / resume / stop)
  server.registerTool(
    "update_enrollment",
    {
      title: "Update Contact Follow-Up Status",
      description: "Pause, resume, or stop a specific contact's follow-up enrollment.",
      inputSchema: {
        id: z.string().min(1).describe("Enrollment ID (e.g. 'enr_1234abcd')."),
        status: z.enum(["active", "paused", "stopped"]),
      },
      annotations: {
        readOnlyHint: false,
      },
    },
    async ({ id, status }) => {
      try {
        const updated = await store.updateEnrollment(id, { status });
        return ok(updated);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 15. Mark replied / do-not-email
  server.registerTool(
    "mark_replied",
    {
      title: "Mark Recipient Replied",
      description:
        "Mark one or more email addresses as having replied (or opted out). Immediately stops all active follow-ups for them and skips them in future sends.",
      inputSchema: {
        emails: z
          .union([z.string().email(), z.array(z.string().email())])
          .describe("Email address(es) that replied."),
        replied: z
          .boolean()
          .optional()
          .default(true)
          .describe("Set true to mark replied/suppress, false to clear suppression."),
        snippet: z.string().optional().describe("Optional note or reply snippet."),
      },
      annotations: {
        readOnlyHint: false,
      },
    },
    async ({ emails, replied, snippet }) => {
      try {
        const list = Array.isArray(emails) ? emails : [emails];
        const results = [];
        for (const email of list) {
          results.push(
            await store.markContactReplied(email, {
              replied,
              snippet,
              source: "mcp",
            })
          );
        }
        return ok({ updated: results.length, results });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 16. Check replies right now
  server.registerTool(
    "check_replies",
    {
      title: "Check Replies Now",
      description:
        "Check for replies from active enrolled contacts (using MAIL_REPLY_CHECK_URL / Google Apps Script) and automatically stop their follow-ups.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const result = await strategyRunner.checkRepliesForActiveEnrollments({ force: true });
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 17. Schedule recurring/one-off email (existing cron scheduler)
  server.registerTool(
    "schedule_email",
    {
      title: "Schedule Email",
      description:
        "Schedule an email to be sent once, daily, weekly, monthly, or on a custom cron expression to individual email(s) and/or saved category group(s).",
      inputSchema: {
        name: z.string().optional().describe("Friendly name for this schedule."),
        to: z
          .union([RecipientInput, z.array(RecipientInput)])
          .optional()
          .describe("Recipient email address(es)."),
        groupIds: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("Saved group ID(s) to send to."),
        groupNames: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("Saved group name(s) to send to."),
        cc: z.union([z.string().email(), z.array(z.string().email())]).optional(),
        bcc: z.union([z.string().email(), z.array(z.string().email())]).optional(),
        replyTo: z.string().email().optional(),
        subject: z.string().min(1).describe("Email subject line."),
        text: z.string().optional().describe("Plain-text email body."),
        html: z.string().optional().describe("HTML email body."),
        sendMode: z
          .enum(["to", "bcc", "individual"])
          .optional()
          .default("to")
          .describe("How recipients are addressed ('to', 'bcc', or 'individual')."),
        frequency: z
          .enum(["once", "daily", "weekly", "monthly", "cron"])
          .describe("Schedule frequency."),
        time: z
          .string()
          .optional()
          .describe("24-hour 'HH:MM' time for daily/weekly/monthly schedules (default '09:00')."),
        dayOfWeek: z
          .union([
            z.number().int().min(0).max(7),
            z.string(),
            z.array(z.union([z.number().int().min(0).max(7), z.string()])),
          ])
          .optional()
          .describe("Required for 'weekly': 0-6 or 'sun'..'sat' (or array like ['mon','fri'])."),
        dayOfMonth: z
          .number()
          .int()
          .min(1)
          .max(31)
          .optional()
          .describe("Required for 'monthly': day of month 1-31."),
        cronExpression: z
          .string()
          .optional()
          .describe("Required for 'cron': standard 5-field cron expression, e.g. '0 9 * * 1-5'."),
        runAt: z
          .string()
          .optional()
          .describe("Required for 'once': ISO 8601 date/time, e.g. '2026-12-20T09:00:00+05:30'."),
        timezone: z
          .string()
          .optional()
          .describe(
            `IANA timezone (e.g. 'Asia/Kolkata', 'America/New_York', 'UTC'). Defaults to '${config.defaultTimezone}'.`
          ),
        maxRuns: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Optional maximum number of times to send before completing."),
        enabled: z
          .boolean()
          .optional()
          .default(true)
          .describe("Whether the schedule starts active (default true)."),
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const created = await scheduler.createSchedule(args);
        return ok(created);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 18. List schedules
  server.registerTool(
    "list_schedules",
    {
      title: "List Email Schedules",
      description:
        "List all scheduled emails (active, paused, and completed) along with next run time and last run status.",
      inputSchema: {
        status: z
          .enum(["all", "active", "paused", "completed"])
          .optional()
          .default("all")
          .describe("Filter schedules by status."),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ status }) => {
      try {
        const all = await scheduler.listSchedules();
        const filtered = status === "all" ? all : all.filter((s) => s.status === status);
        return ok({ count: filtered.length, schedules: filtered });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 19. Update schedule
  server.registerTool(
    "update_schedule",
    {
      title: "Update Email Schedule",
      description:
        "Pause, resume, or modify an existing email schedule (recipients, subject, body, frequency, time, timezone).",
      inputSchema: {
        id: z.string().min(1).describe("Schedule ID (e.g. 'sch_1234abcd')."),
        name: z.string().optional(),
        enabled: z.boolean().optional().describe("Set false to pause, true to resume."),
        to: z.union([RecipientInput, z.array(RecipientInput)]).optional(),
        groupIds: z.union([z.string(), z.array(z.string())]).optional(),
        groupNames: z.union([z.string(), z.array(z.string())]).optional(),
        subject: z.string().optional(),
        text: z.string().optional(),
        html: z.string().optional(),
        sendMode: z.enum(["to", "bcc", "individual"]).optional(),
        frequency: z.enum(["once", "daily", "weekly", "monthly", "cron"]).optional(),
        time: z.string().optional(),
        dayOfWeek: z
          .union([
            z.number().int().min(0).max(7),
            z.string(),
            z.array(z.union([z.number().int().min(0).max(7), z.string()])),
          ])
          .optional(),
        dayOfMonth: z.number().int().min(1).max(31).optional(),
        cronExpression: z.string().optional(),
        runAt: z.string().optional(),
        timezone: z.string().optional(),
        maxRuns: z.number().int().min(1).nullable().optional(),
      },
      annotations: {
        readOnlyHint: false,
      },
    },
    async ({ id, ...updates }) => {
      try {
        const updated = await scheduler.updateSchedule(id, updates);
        return ok(updated);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 20. Delete schedule
  server.registerTool(
    "delete_schedule",
    {
      title: "Delete Email Schedule",
      description: "Cancel and delete a scheduled email by its ID.",
      inputSchema: {
        id: z.string().min(1).describe("Schedule ID to delete."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    async ({ id }) => {
      try {
        const deleted = await scheduler.deleteSchedule(id);
        if (!deleted) {
          return fail(new Error(`Schedule "${id}" not found.`));
        }
        return ok({ deleted: true, id });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 21. Trigger schedule immediately
  server.registerTool(
    "trigger_schedule_now",
    {
      title: "Run Schedule Now",
      description:
        "Immediately send a scheduled email once right now (useful for testing without waiting for the scheduled time).",
      inputSchema: {
        id: z.string().min(1).describe("Schedule ID to trigger immediately."),
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
      },
    },
    async ({ id }) => {
      try {
        const result = await scheduler.executeSchedule(id, { manual: true });
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 22. Get email logs
  server.registerTool(
    "get_email_logs",
    {
      title: "Get Email Logs",
      description: "View recent sent and failed email delivery logs stored in Firebase/storage.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .default(20)
          .describe("Maximum number of log entries to return (default 20)."),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ limit }) => {
      try {
        const logs = await store.listLogs(limit);
        return ok({ count: logs.length, logs });
      } catch (err) {
        return fail(err);
      }
    }
  );

  return server;
}
