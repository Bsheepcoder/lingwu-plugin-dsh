/**
 * lingwu-plugin-dsh — 灵坞 × DeepSeek Harness 桥接插件（Cordis 宿主插件）。
 *
 * 只做三件事，业务状态机、气泡 UI、仲裁都在灵坞主进程：
 *  1. 观察 dsh 的 session/event，整理活跃会话的实时过程（回合/步/工具/回复片段）；
 *  2. 记录 approval/asked / approval/decided 审批审计事件，关联 tool/call 的参数摘要；
 *  3. 在 127.0.0.1 起一个带随机 token 的只读状态 + 控制口（GET /state、POST /control），
 *     并把端口/令牌写到 ~/.dsh/storages/lingwu-plugin-dsh/bridge.json 供灵坞发现。
 *
 * 约束：不 import 任何第三方包（不依赖 profile 的依赖图）；任何异常都吞掉并记录，
 * 绝不影响 dsh 自身运行；卸载时关闭服务并删掉发现文件，dsh 恢复原样。
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const name = "lingwu-plugin-dsh";
export const inject = ["agents"];

const PLUGIN_VERSION = "0.1.0";
const BRIDGE_SCHEMA = "lingwu-dsh-plugin/1";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_SESSIONS = 32;
const MAX_CALLS = 40;

function logWarn(ctx, ...args) {
  try {
    ctx?.logger?.warn?.("[lingwu-plugin-dsh]", ...args);
  } catch {
    /* 日志失败不影响功能 */
  }
}

function truncate(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function basenameOf(dir) {
  if (!dir) return undefined;
  const parts = String(dir).replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

function obj(value) {
  return value && typeof value === "object" ? value : {};
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .join(" ")
    .trim();
}

/**
 * 把 tool/call 的 arguments（模型给的 JSON 字符串）压成一行可读摘要。
 * 只用于气泡/审批提示，不落盘。
 */
export function summarizeToolCall(toolName, rawArgs) {
  const tool = truncate(toolName || "tool", 60);
  let parsed;
  try {
    parsed = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
  } catch {
    parsed = undefined;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const parts = [];
    if (typeof parsed.description === "string" && parsed.description.trim()) {
      parts.push(truncate(parsed.description, 60));
    }
    for (const key of ["command", "cmd", "path", "file_path", "filePath", "pattern", "url", "query", "prompt", "message"]) {
      if (typeof parsed[key] === "string" && parsed[key].trim()) {
        parts.push(truncate(parsed[key], 140));
        break;
      }
    }
    if (parts.length) return truncate(`${tool} · ${parts.join(" · ")}`, 200);
  }
  const raw = typeof rawArgs === "string" ? rawArgs : "";
  return truncate(raw ? `${tool} · ${raw}` : tool, 200);
}

/** 会话/审批的轻量跟踪器；纯内存，不写 dsh 日志。 */
export function createTracker(agentsProvider) {
  const sessions = new Map();
  const approvals = new Map();

  function prune() {
    if (sessions.size <= MAX_SESSIONS) return;
    const entries = [...sessions.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    for (const rec of entries) {
      if (sessions.size <= MAX_SESSIONS) break;
      if (isLive(rec.id)) continue;
      sessions.delete(rec.id);
      for (const id of rec.approvalIds) approvals.delete(id);
    }
  }

  function isLive(sessionId) {
    try {
      return Boolean(agentsProvider()?.get?.(sessionId));
    } catch {
      return false;
    }
  }

  function ensure(session, now) {
    const id = String(obj(session).id ?? "").trim();
    if (!id) return undefined;
    let rec = sessions.get(id);
    if (!rec) {
      const header = obj(obj(session).header);
      rec = {
        id,
        title: "",
        cwd: typeof header.cwd === "string" ? header.cwd : "",
        prompt: "",
        startedAt: now,
        updatedAt: now,
        lastSeq: -1,
        state: "idle",
        turnOpen: false,
        turn: 0,
        step: 0,
        pendingTools: new Set(),
        calls: new Map(),
        approvalIds: new Set(),
        activity: null,
        lastReply: "",
      };
      sessions.set(id, rec);
      prune();
    } else if (!rec.cwd) {
      const cwd = obj(obj(session).header).cwd;
      if (typeof cwd === "string") rec.cwd = cwd;
    }
    return rec;
  }

  function recomputeState(rec) {
    if (rec.approvalIds.size > 0) return "waiting";
    if (rec.pendingTools.size > 0) return "working";
    if (rec.turnOpen) return "thinking";
    return "idle";
  }

  function rememberCall(rec, callId, info, now) {
    if (!callId) return;
    rec.calls.set(callId, { ...info, at: now });
    if (rec.calls.size > MAX_CALLS) {
      const oldest = [...rec.calls.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) rec.calls.delete(oldest[0]);
    }
  }

  function handle(session, event) {
    const now = Date.now();
    const rec = ensure(session, now);
    if (!rec) return;
    const seq = typeof obj(event).seq === "number" ? event.seq : undefined;
    // 已提交日志可能因恢复重放；旧 seq 不能覆盖新状态。
    if (seq !== undefined && seq <= rec.lastSeq) return;
    if (seq !== undefined) rec.lastSeq = seq;
    rec.updatedAt = now;

    const type = String(event?.type ?? "");
    const data = obj(event?.data);

    switch (type) {
      case "session/title": {
        if (typeof data.title === "string" && data.title.trim()) {
          rec.title = truncate(data.title, 120);
        }
        break;
      }
      case "user/message": {
        const text = textOfContent(data.content);
        if (text && !rec.prompt) rec.prompt = truncate(text, 140);
        break;
      }
      case "turn/start": {
        rec.turnOpen = true;
        rec.turn = Number(data.turn) || rec.turn + 1;
        rec.step = 0;
        rec.pendingTools.clear();
        rec.state = "thinking";
        rec.activity = { kind: "turn", label: "开始处理", at: now };
        break;
      }
      case "step/start": {
        rec.turn = Number(data.turn) || rec.turn;
        rec.step = Number(data.step) || rec.step + 1;
        rec.state = rec.pendingTools.size > 0 ? "working" : "thinking";
        rec.activity = {
          kind: "thinking",
          label: `第 ${rec.step} 步`,
          turn: rec.turn,
          step: rec.step,
          at: now,
        };
        break;
      }
      case "tool/call": {
        const callId = typeof data.callId === "string" ? data.callId : "";
        const toolName = truncate(data.name ?? "tool", 60);
        const detail = summarizeToolCall(toolName, data.arguments);
        if (callId) {
          rec.pendingTools.add(callId);
          rememberCall(rec, callId, { name: toolName, detail }, now);
        }
        rec.state = "working";
        rec.activity = {
          kind: "tool",
          toolName,
          label: detail,
          detail,
          callId: callId || undefined,
          at: now,
        };
        break;
      }
      case "tool/result": {
        const callId =
          typeof obj(data.message).toolCallId === "string" ? obj(data.message).toolCallId : "";
        if (callId) rec.pendingTools.delete(callId);
        const call = callId ? rec.calls.get(callId) : undefined;
        rec.state = rec.approvalIds.size > 0 ? "waiting" : rec.pendingTools.size > 0 ? "working" : rec.turnOpen ? "thinking" : "idle";
        rec.activity = {
          kind: "tool_result",
          toolName: call?.name,
          label: call ? `${call.name} 完成` : "工具完成",
          detail: call?.detail,
          isError: Boolean(obj(data.message).isError),
          at: now,
        };
        break;
      }
      case "assistant/message": {
        const message = obj(data.message);
        const text = textOfContent(message.content);
        if (text) rec.lastReply = truncate(text, 200);
        rec.state = recomputeState(rec);
        rec.activity = {
          kind: "reply",
          label: text ? truncate(text, 120) : "正在回复",
          preview: rec.lastReply || undefined,
          turn: Number(data.turn) || rec.turn,
          step: Number(data.step) || rec.step,
          at: now,
        };
        break;
      }
      case "approval/asked": {
        const id = typeof data.id === "string" ? data.id : "";
        if (!id) break;
        const callId = typeof data.callId === "string" ? data.callId : "";
        const toolName = truncate(data.toolName ?? "tool", 60);
        const reason = truncate(data.reason ?? "", 500);
        const call = callId ? rec.calls.get(callId) : undefined;
        const approval = {
          id,
          sessionId: rec.id,
          toolName,
          callId: callId || undefined,
          reason: reason || undefined,
          detail: call?.detail ?? summarizeToolCall(toolName, ""),
          title: rec.title || undefined,
          cwd: rec.cwd || undefined,
          askedAt: now,
        };
        approvals.set(id, approval);
        rec.approvalIds.add(id);
        rec.state = "waiting";
        rec.activity = {
          kind: "approval",
          toolName,
          label: approval.detail,
          reason: approval.reason,
          approvalId: id,
          at: now,
        };
        break;
      }
      case "approval/decided": {
        const id = typeof data.id === "string" ? data.id : "";
        if (id) {
          approvals.delete(id);
          rec.approvalIds.delete(id);
        }
        const outcome = typeof data.outcome === "string" ? data.outcome : "decided";
        rec.state = recomputeState(rec);
        rec.activity = {
          kind: "approval_decided",
          label: outcome === "allowed-once" ? "已允许" : outcome === "rejected" ? "已拒绝" : outcome === "cancelled" ? "已取消" : "审批结束",
          outcome,
          at: now,
        };
        break;
      }
      case "turn/end": {
        rec.turnOpen = false;
        rec.pendingTools.clear();
        for (const id of [...rec.approvalIds]) approvals.delete(id);
        rec.approvalIds.clear();
        const reason = obj(data.reason);
        const kind = typeof reason.kind === "string" ? reason.kind : "";
        rec.state = /error|fail/i.test(kind) ? "error" : "idle";
        rec.activity = {
          kind: "done",
          label: rec.state === "error" ? "出错" : kind === "cancelled" || kind === "canceled" ? "已终止" : "完成",
          reason: kind || undefined,
          at: now,
        };
        break;
      }
      default:
        break;
    }
  }

  function seedLive(now) {
    let list = [];
    try {
      list = agentsProvider()?.list?.() ?? [];
    } catch {
      list = [];
    }
    for (const agent of list) {
      const session = obj(agent).session;
      if (!session) continue;
      ensure(session, now);
    }
  }

  function cancel(sessionId) {
    let agent;
    try {
      agent = agentsProvider()?.get?.(sessionId);
    } catch {
      agent = undefined;
    }
    if (!agent) return { ok: false, error: "session-not-live", statusCode: 404 };
    try {
      agent.cancel({ kind: "user" }, { keepInbox: true });
    } catch (error) {
      return { ok: false, error: truncate(error?.message ?? String(error), 160), statusCode: 500 };
    }
    const rec = sessions.get(sessionId);
    if (rec) rec.updatedAt = Date.now();
    return { ok: true };
  }

  function snapshot() {
    const now = Date.now();
    seedLive(now);
    const list = [];
    for (const rec of sessions.values()) {
      const agent = (() => {
        try {
          return agentsProvider()?.get?.(rec.id);
        } catch {
          return undefined;
        }
      })();
      list.push({
        id: rec.id,
        title: rec.title || undefined,
        cwd: rec.cwd || undefined,
        label: basenameOf(rec.cwd),
        prompt: rec.prompt || undefined,
        live: Boolean(agent),
        status: agent ? String(agent.status ?? "idle") : "idle",
        state: rec.state,
        confidence: "observed",
        turn: rec.turn,
        step: rec.step,
        pendingTools: rec.pendingTools.size,
        activity: rec.activity ?? undefined,
        lastReply: rec.lastReply || undefined,
        startedAt: rec.startedAt,
        updatedAt: rec.updatedAt,
        lastSeq: rec.lastSeq,
        approvalIds: [...rec.approvalIds],
      });
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      schema: BRIDGE_SCHEMA,
      plugin: { name, version: PLUGIN_VERSION },
      pid: process.pid,
      now,
      sessions: list,
      approvals: [...approvals.values()],
    };
  }

  return { handle, snapshot, cancel, seedLive };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body-too-large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function discoveryFile() {
  const home = process.env.DSH_HOME?.trim() || path.join(homedir(), ".dsh");
  return path.join(home, "storages", "lingwu-plugin-dsh", "bridge.json");
}

async function startBridge(ctx, tracker) {
  const token = randomBytes(24).toString("hex");
  const startedAt = Date.now();
  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      logWarn(ctx, "bridge request failed", error);
      try {
        if (!res.headersSent) res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: "internal" }));
      } catch {
        /* 连接已关闭 */
      }
    });
  });

  async function handleRequest(req, res) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const alt = typeof req.headers["x-lingwu-token"] === "string" ? req.headers["x-lingwu-token"] : "";
    if (header !== `Bearer ${token}` && alt !== token) {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/state") {
      res.statusCode = 200;
      res.end(JSON.stringify(tracker.snapshot()));
      return;
    }
    if (req.method === "POST" && url.pathname === "/control") {
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || "{}");
      } catch {
        res.statusCode = 400;
        res.end(JSON.stringify({ ok: false, error: "bad-json" }));
        return;
      }
      const action = String(payload?.action ?? "");
      if (action === "cancel") {
        const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
        if (!sessionId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: "missing-session-id" }));
          return;
        }
        const result = tracker.cancel(sessionId);
        res.statusCode = result.ok ? 200 : result.statusCode ?? 500;
        res.end(JSON.stringify({ ok: result.ok, action: "cancel", sessionId, ...(result.error ? { error: result.error } : {}) }));
        return;
      }
      res.statusCode = 400;
      res.end(JSON.stringify({ ok: false, error: "unknown-action" }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not-found" }));
  }

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  let port;
  try {
    const address = server.address();
    port = typeof address === "object" && address ? address.port : 0;
  } catch {
    port = 0;
  }
  if (!port) {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    throw new Error("bridge failed to bind loopback port");
  }

  const file = discoveryFile();
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    const record = {
      schema: BRIDGE_SCHEMA,
      name,
      version: PLUGIN_VERSION,
      pid: process.pid,
      port,
      token,
      startedAt,
      updatedAt: Date.now(),
    };
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    logWarn(ctx, "write discovery file failed", error);
    try {
      server.close();
    } catch {
      /* ignore */
    }
    throw error;
  }

  return {
    port,
    file,
    cleanup() {
      try {
        server.close();
      } catch {
        /* ignore */
      }
      try {
        const current = JSON.parse(readFileSync(file, "utf8"));
        if (current.pid === process.pid && current.token === token) rmSync(file, { force: true });
      } catch {
        /* 文件已被删或替换 */
      }
    },
  };
}

/** Cordis 插件入口。 */
export async function apply(ctx) {
  const tracker = createTracker(() => ctx.agents);
  try {
    tracker.seedLive(Date.now());
  } catch {
    /* ignore */
  }
  ctx.on("session/event", (session, event) => {
    try {
      tracker.handle(session, event);
    } catch (error) {
      logWarn(ctx, "handle session event failed", error);
    }
  });

  let cleanup = () => {};
  try {
    const runtime = await startBridge(ctx, tracker);
    cleanup = runtime.cleanup;
  } catch (error) {
    // 桥接失败（极端情况下端口/文件不可写）不影响 dsh 主流程；灵坞会回落到 projcache 观察器。
    logWarn(ctx, "bridge unavailable", error);
  }
  ctx.effect(
    () => () => {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    },
    "lingwu-plugin-dsh.bridge",
  );
}
