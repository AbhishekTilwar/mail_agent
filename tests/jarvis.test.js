import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";

async function boot(t, overrides = {}, deps = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jarvis-test-"));
  const { app, stopAll } = await createApp(
    { dataDir: tmpDir, startBackground: false, keepAliveMinutes: 0, ...overrides },
    { startBackground: false, ...deps },
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { stopAll(); await new Promise((r) => server.close(r)); });
  return base;
}

const post = (base, p, body, headers = {}) => fetch(`${base}${p}`, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
});
const chat = async (base, text) => (await post(base, "/api/assistant/chat", { text })).json();

test("Jarvis: direct commands need no LLM (task, reminder, open app)", async (t) => {
  const base = await boot(t);

  const add = await chat(base, "Add swimming to Saturday tasks");
  assert.equal(add.action?.type, "create_task");
  assert.equal(add.source, "direct");

  const rem = await chat(base, "Remind me to call Rahul at 7 PM");
  assert.equal(rem.action?.type, "create_reminder");

  const open = await chat(base, "Open Chat GPT and ask: Explain Java multithreading");
  assert.equal(open.action?.type, "open_app");
  assert.equal(open.action.app, "ChatGPT");
  assert.match(open.action.prompt, /multithreading/);

  const list = await (await fetch(`${base}/api/tasks`)).json();
  assert.ok(list.tasks.some((x) => x.title.toLowerCase().includes("swimming")));

  const done = await chat(base, "Mark swimming as completed");
  assert.equal(done.action?.type, "complete_task");
});

test("Jarvis: CRUD endpoints + device register + activity audit", async (t) => {
  const base = await boot(t);

  const created = await (await post(base, "/api/tasks", { title: "Gym", priority: "high" })).json();
  assert.ok(created.task?.id);
  const patched = await (await fetch(`${base}/api/tasks/${created.task.id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "completed" }),
  })).json();
  assert.equal(patched.task.status, "completed");
  const del = await fetch(`${base}/api/tasks/${created.task.id}`, { method: "DELETE" });
  assert.equal(del.status, 200);

  const dev = await (await post(base, "/api/device/register", { deviceId: "phone-1", platform: "android", model: "Pixel" })).json();
  assert.equal(dev.device.id, "phone-1");

  const act = await (await fetch(`${base}/api/agent/activity`)).json();
  assert.ok(act.activity.length > 0);
});

test("Jarvis: email categories come from mailing logs", async (t) => {
  const base = await boot(t);
  const cats = await (await fetch(`${base}/api/emails/categories`)).json();
  assert.equal(cats.provider, "mailing-logs");
  assert.ok(Array.isArray(cats.categories));
});

test("Jarvis: LLM tool call creates a task (mocked Groq/Grok fetch)", async (t) => {
  const fakeFetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: { content: JSON.stringify({ reply: "Sure — adding that now.", tool: "create_task", args: { title: "Book flights", priority: "high" } }) },
      }],
    }),
  });
  const base = await boot(t, { groqApiKey: "gsk_test" }, { fetch: fakeFetch });
  // Direct router would not match this phrasing, so it must reach the LLM path.
  const res = await chat(base, "Could you please put booking flights on my list, it's urgent");
  assert.equal(res.action?.type, "create_task");
  const list = await (await fetch(`${base}/api/tasks`)).json();
  assert.ok(list.tasks.some((x) => x.title === "Book flights"));
});

test("Jarvis: JARVIS_TOKEN guards the API when configured", async (t) => {
  const base = await boot(t, { jarvisToken: "s3cret-token" });
  const noAuth = await fetch(`${base}/api/tasks`);
  assert.equal(noAuth.status, 401);
  const ok = await fetch(`${base}/api/tasks`, { headers: { Authorization: "Bearer s3cret-token" } });
  assert.equal(ok.status, 200);
});

test("Jarvis: due reminder fires on cron tick and queues a device notification", async (t) => {
  const base = await boot(t);
  await post(base, "/api/device/register", { deviceId: "phone-9", platform: "android", model: "emulator" });
  await post(base, "/api/reminders", { title: "Call Rahul", scheduledAt: new Date(Date.now() - 1000).toISOString() });
  const tick = await (await fetch(`${base}/cron/tick`)).json();
  assert.equal(tick.jarvisRemindersFired, 1);
  const pending = await (await post(base, "/api/device/notifications", { deviceId: "phone-9" })).json();
  assert.equal(pending.pending.length, 1);
  assert.match(pending.pending[0].body, /Call Rahul/);
});
