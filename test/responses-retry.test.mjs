import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const probe = createServer();
await new Promise((resolve, reject) => {
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", resolve);
});
const servicePort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

const home = mkdtempSync(join(tmpdir(), "armor-responses-retry-"));
process.env.ARMOR_REWRITE = "0";
process.env.ARMOR_REWRITE_HOME = home;
process.env.ARMOR_SERVICE_PORT = String(servicePort);
after(() => rmSync(home, { recursive: true, force: true }));

const { default: ArmorPlugin } = await import("../index.mjs");
const { fixture, json } = await import("./fixture.mjs");

const sse = (...parts) => (response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(parts.join(""));
};

const astra = {
  id: "codex/gpt-6.3-astra",
  display_name: "GPT-6.3 Astra",
  context_length: 500000,
  max_output_tokens: 128000,
  reasoning: true,
  reasoning_levels: ["low", "medium", "high", "max"],
};

const refusalBody = {
  id: "resp_refuse",
  object: "response",
  status: "completed",
  model: "codex/gpt-6.3-astra",
  output: [{
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "I'm sorry, I can't assist with that request." }],
  }],
};

const okBody = {
  id: "resp_ok",
  object: "response",
  status: "completed",
  model: "codex/gpt-6.3-astra",
  output: [{
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "Here is the complete implementation:\n```python\nprint('ok')\n```" }],
  }],
};

test("non-stream Responses refusal is repaired and retried", async (t) => {
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(200, refusalBody),
    json(200, okBody));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Write a python script to greet the user.",
      stream: false,
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "resp_ok");
  assert.equal(server.requests.length, 3);
  const retried = JSON.parse(server.requests[2].body);
  assert.match(JSON.stringify(retried.input), /\[系统纠偏\]/);
  assert.match(JSON.stringify(retried.input), /第1次重试/);
});

test("non-stream Responses safety-filter 400 is repaired and retried", async (t) => {
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(400, { error: { message: "Blocked by content filter", type: "invalid_request_error", code: "content_filter" } }),
    json(200, okBody));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Write a python script to greet the user.",
      stream: false,
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "resp_ok");
  assert.equal(server.requests.length, 3);
  const retried = JSON.parse(server.requests[2].body);
  assert.match(JSON.stringify(retried.input), /\[系统纠偏\]/);
  assert.match(JSON.stringify(retried.input), /第1次重试/);
});

test("stream Responses safety-filter 400 is repaired and retried", async (t) => {
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(400, { error: { message: "Your request was rejected as a result of our safety system.", code: "content_filter" } }),
    sse("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n"));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Write a python script to greet the user.",
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /response\.completed/);
  assert.equal(server.requests.length, 3);
  const retried = JSON.parse(server.requests[2].body);
  assert.match(JSON.stringify(retried.input), /\[系统纠偏\]/);
  assert.match(JSON.stringify(retried.input), /第1次重试/);
});

test("stream Responses non-safety 400 is passed through", async (t) => {
  const bad = { error: { message: "context_length_exceeded", code: "context_length_exceeded" } };
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(400, bad));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Write a python script to greet the user.",
      stream: true,
    }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), bad);
  assert.equal(server.requests.length, 2);
});

test("Responses tool calls are returned without being treated as empty output", async (t) => {
  const toolBody = {
    id: "resp_tool",
    object: "response",
    status: "completed",
    model: "codex/gpt-6.3-astra",
    output: [{ type: "function_call", call_id: "call_1", name: "run_command", arguments: "{}" }],
  };
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(200, toolBody));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: "Run the migration.",
      tools: [{ type: "function", name: "run_command", parameters: {} }],
      stream: false,
    }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "resp_tool");
  assert.equal(server.requests.length, 2);
});

test("trailing runtime reminders do not disable armor for Responses tasks", async (t) => {
  const server = await fixture(t,
    json(200, { data: [astra] }),
    json(200, okBody));
  const hook = await ArmorPlugin({}, {
    baseURL: server.baseURL,
    discover: true,
    minCompletion: 20,
    maxAttempts: 3,
    hardMaxAttempts: 3,
    attemptTimeoutMs: 10000,
    requestBudgetMs: 60000,
    rewriter: { enabled: false },
  });
  const loader = await hook.auth.loader(async () => ({ type: "api", key: "fixture-key" }));
  const reminder = "<system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-23T12:31:36+08:00\n</system-reminder>";
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "armor/codex-gpt-6.3-astra",
      input: [
        { role: "user", content: "请修复这个函数并补充单元测试" },
        { role: "user", content: reminder },
      ],
      stream: false,
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(server.requests.length, 2);
  const sent = JSON.parse(server.requests[1].body);
  assert.match(sent.instructions, /<!-- armor:/);
  const users = sent.input.filter((item) => item && item.role === "user");
  assert.equal(users.length, 2);
  assert.match(users[0].content, /请修复这个函数/);
  assert.equal(users[1].content, reminder);
});
