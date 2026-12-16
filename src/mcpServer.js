import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const RecipientInput = z.union([
  z.string().email(),
  z.object({
    email: z.string().email(),
    name: z.string().optional(),
  }),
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

export function createMcpServer({ config, store, mailer, scheduler }) {
  const server = new McpServer({
    name: "mailing-mcp",
    version: "1.0.0",
  });

  // 1. Verify SMTP
  server.registerTool(
    "verify_smtp",
    {
      title: "Verify Mail Configuration",
      description:
        "Verify the mail connection (Brevo/Resend/Webhook HTTPS API or Nodemailer SMTP) and optionally send a quick test email to verify delivery.",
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
            subject: "Mailing MCP - SMTP Test",
            text: `Your Mailing MCP server SMTP connection (${status.host}) is working properly.`,
          });
          return ok({ verified: true, smtp: status, testEmail: sent });
        }
        return ok({ verified: true, smtp: status });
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
        "Send an email immediately via Nodemailer to one or more individuals ('to') and/or saved recipient groups ('groupIds' or 'groupNames').",
      inputSchema: {
        to: z
          .union([RecipientInput, z.array(RecipientInput)])
          .optional()
          .describe("Recipient email address(es), e.g. 'alice@example.com' or [{ email, name }]."),
        groupIds: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("One or more saved group IDs to send to."),
        groupNames: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("One or more saved group names to send to (e.g. 'daily-standup')."),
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

  // 3. Create or upsert recipient group
  server.registerTool(
    "create_group",
    {
      title: "Create Recipient Group",
      description:
        "Create (or replace if the same name exists) a reusable group of email recipients.",
      inputSchema: {
        name: z.string().min(1).describe("Group name, e.g. 'team' or 'newsletter'."),
        description: z.string().optional().describe("Optional description of this group."),
        recipients: z
          .array(RecipientInput)
          .min(1)
          .describe("List of recipients (email strings or { email, name } objects)."),
      },
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
      },
    },
    async ({ name, description, recipients }) => {
      try {
        const result = await store.upsertGroup({ name, description, recipients });
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 4. List groups
  server.registerTool(
    "list_groups",
    {
      title: "List Recipient Groups",
      description: "List all saved recipient groups and their members.",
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

  // 5. Update group
  server.registerTool(
    "update_group",
    {
      title: "Update Recipient Group",
      description:
        "Update a saved recipient group: rename it, change description, add recipients, remove emails, or replace the entire member list.",
      inputSchema: {
        group: z.string().min(1).describe("Group ID or group name to update."),
        name: z.string().optional().describe("New group name."),
        description: z.string().optional().describe("New group description."),
        addRecipients: z
          .array(RecipientInput)
          .optional()
          .describe("Recipients to add to the group."),
        removeEmails: z
          .array(z.string().email())
          .optional()
          .describe("Email addresses to remove from the group."),
        replaceRecipients: z
          .array(RecipientInput)
          .optional()
          .describe("Replace all existing members with this list."),
      },
      annotations: {
        readOnlyHint: false,
      },
    },
    async ({ group, ...updates }) => {
      try {
        const updated = await store.updateGroup(group, updates);
        return ok(updated);
      } catch (err) {
        return fail(err);
      }
    }
  );

  // 6. Delete group
  server.registerTool(
    "delete_group",
    {
      title: "Delete Recipient Group",
      description: "Delete a saved recipient group by ID or name.",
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

  // 7. Schedule email
  server.registerTool(
    "schedule_email",
    {
      title: "Schedule Email",
      description:
        "Schedule an email to be sent once, daily, weekly, monthly, or on a custom cron expression to individual email(s) and/or saved group(s).",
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

  // 8. List schedules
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

  // 9. Update schedule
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

  // 10. Delete schedule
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

  // 11. Trigger schedule immediately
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

  // 12. Get email logs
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
