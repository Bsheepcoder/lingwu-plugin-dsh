import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { apply, summarizeToolCall } from "../lib/index.js";

async function withPlugin(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "lingwu-plugin-dsh-"));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    await fn(dir);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  }
}

function makeCtx() {
  const handlers = new Map();
  const cleanups = [];
  let cancelled = [];
  const agent = {
    id: "session-1",
    status: "running",
    session: { id: "session-1", header: { cwd: "/work/demo" } },
    cancel(cause, options) {
      cancelled.push({ cause, options });
    },
  };
  return {
    cancelled,
    agents: {
      get: (id) => (id === "session-1" ? agent : undefined),
      list: () => [agent],
    },
    logger: { warn: () => {} },
    on(name, cb) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(cb);
    },
    emit(name, ...args) {
      for (const cb of handlers.get(name) ?? []) cb(...args);
    },
    effect(cb) {
      const disposer = cb();
      if (typeof disposer === "function") cleanups.push(disposer);
    },
    cleanup() {
      for (const c of cleanups.splice(0)) c();
    },
  };
}

const authFetch = (token) => (url, init = {}) =>
  fetch(url, {
    ...init,
    headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
  });

test("summarizeToolCall 提取 bash / 文件工具的可读摘要", () => {
  assert.equal(
    summarizeToolCall("bash", JSON.stringify({ description: "看目录", command: "ls -la" })),
    "bash · 看目录 · ls -la",
  );
  assert.equal(summarizeToolCall("read_file", JSON.stringify({ path: "/tmp/a.txt" })), "read_file · /tmp/a.txt");
  assert.equal(summarizeToolCall("tool", "not json"), "tool · not json");
});

test("插件：写发现文件、/state 汇报过程与审批、/control 取消会话、卸载清理", async () => {
  await withPlugin(async (home) => {
    const ctx = makeCtx();
    await apply(ctx);
    const file = path.join(home, "storages", "lingwu-plugin-dsh", "bridge.json");
    const info = JSON.parse(await readFile(file, "utf8"));
    assert.equal(info.schema, "lingwu-dsh-plugin/1");
    assert.equal(info.name, "lingwu-plugin-dsh");
    assert.equal(info.port > 0, true);
    assert.equal(typeof info.token, "string");
    assert.equal((await stat(file)).mode & 0o077, 0);

    const base = `http://127.0.0.1:${info.port}`;
    // 未授权
    const unauth = await fetch(`${base}/state`);
    assert.equal(unauth.status, 401);
    const get = authFetch(info.token);

    const session = { id: "session-1", header: { cwd: "/work/demo" } };
    const emit = (seq, type, data) => ctx.emit("session/event", session, { type, seq, time: Date.now(), data });

    emit(1, "turn/start", { turn: 1 });
    emit(2, "step/start", { turn: 1, step: 1 });
    emit(3, "tool/call", { turn: 1, step: 1, callId: "call_1", name: "bash", arguments: JSON.stringify({ description: "跑测试", command: "npm test" }) });

    let state = await (await get(`${base}/state`)).json();
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0].state, "working");
    assert.equal(state.sessions[0].live, true);
    assert.equal(state.sessions[0].pendingTools, 1);
    assert.match(state.sessions[0].activity.label, /npm test/);

    emit(4, "approval/asked", { id: "ap-1", toolName: "bash", callId: "call_1", reason: "需要在工作区外执行命令" });
    state = await (await get(`${base}/state`)).json();
    assert.equal(state.sessions[0].state, "waiting");
    assert.equal(state.approvals.length, 1);
    assert.equal(state.approvals[0].toolName, "bash");
    assert.match(state.approvals[0].detail, /npm test/);
    assert.equal(state.approvals[0].reason, "需要在工作区外执行命令");

    // 旧 seq 不覆盖
    emit(2, "approval/decided", { id: "ap-1", outcome: "rejected" });
    state = await (await get(`${base}/state`)).json();
    assert.equal(state.approvals.length, 1);

    emit(5, "approval/decided", { id: "ap-1", outcome: "allowed-once" });
    emit(6, "tool/result", { turn: 1, step: 1, message: { role: "tool", toolCallId: "call_1", content: [], isError: false, id: "m1" } });
    emit(7, "assistant/message", { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "text", text: "测试全部通过" }] } });
    state = await (await get(`${base}/state`)).json();
    assert.equal(state.approvals.length, 0);
    assert.equal(state.sessions[0].state, "thinking");
    assert.equal(state.sessions[0].lastReply, "测试全部通过");

    // 取消控制
    const res = await get(`${base}/control`, {
      method: "POST",
      headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel", sessionId: "session-1" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(ctx.cancelled, [{ cause: { kind: "user" }, options: { keepInbox: true } }]);

    const missing = await get(`${base}/control`, {
      method: "POST",
      headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel", sessionId: "nope" }),
    });
    assert.equal(missing.status, 404);

    ctx.cleanup();
    await assert.rejects(stat(file), { code: "ENOENT" });
  });
});
