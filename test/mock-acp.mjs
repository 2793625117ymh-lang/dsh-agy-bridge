#!/usr/bin/env node
/**
 * 测试替身：假装自己是 `dsh --profile acp`。
 *
 * 只用 node 起，不碰真模型。协议面按 @deepseek-ai/dsh-acp 的真实字段实现，
 * 包括 session/resume 的 cwd 严格校验，这样 resume 走错路径能在测试里炸出来。
 *
 * 注入：DSH_EXE=node  DSH_CLI=<本文件绝对路径>  MOCK_ACP_LOG=<记录文件>
 */
import fs from "node:fs";
import readline from "node:readline";

const LOG = process.env.MOCK_ACP_LOG || "";
const STATE = process.env.MOCK_ACP_STATE || "";
const DEFAULT_MODEL = '["deepseek-official","deepseek-v4-flash"]';

/** 会话表必须跨进程存活，否则 resume 会被自己的替身判成 not resumable。 */
function loadSessions() {
  if (!STATE) return {};
  try {
    return JSON.parse(fs.readFileSync(STATE, "utf8")) || {};
  } catch {
    return {};
  }
}

function saveSessions(map) {
  if (!STATE) return;
  try {
    fs.writeFileSync(STATE, JSON.stringify(map), "utf8");
  } catch {
    /* 落盘失败不影响协议 */
  }
}

const sessions = new Map(Object.entries(loadSessions()));
let sessionSeq = 0;
let serverReqSeq = 900000;
let curModel = DEFAULT_MODEL;
let curEffort = "high";
let activePrompt = null;

function log(entry) {
  if (!LOG) return;
  try {
    fs.appendFileSync(LOG, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    /* 记录失败不影响协议 */
  }
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function reply(id, result) {
  out({ jsonrpc: "2.0", id: id, result: result });
}

function replyError(id, message) {
  out({ jsonrpc: "2.0", id: id, error: { code: -32602, message: message } });
}

function notify(method, params) {
  out({ jsonrpc: "2.0", method: method, params: params });
}

function configOptions() {
  return [
    {
      id: "model", name: "Model", category: "model", type: "select",
      currentValue: curModel,
      options: [{
        group: "deepseek-official", name: "DeepSeek",
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
          { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
        ],
      }],
    },
    {
      id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select",
      currentValue: curEffort,
      options: [
        { value: "off", name: "Off" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    },
  ];
}

function sendUpdate(sessionId, update) {
  notify("session/update", { sessionId: sessionId, update: update });
}

function finishPrompt(stopReason) {
  if (!activePrompt) return;
  const ap = activePrompt;
  activePrompt = null;
  reply(ap.rpcId, { stopReason: stopReason });
}

function handlePrompt(msg) {
  const p = msg.params || {};
  const sid = p.sessionId;
  if (!sessions.has(sid)) {
    replyError(msg.id, "session not found: " + sid);
    return;
  }
  if (activePrompt) {
    replyError(msg.id, "a prompt is already in flight for this session");
    return;
  }
  activePrompt = { rpcId: msg.id, sessionId: sid, waitingPerm: false, cancelled: false };

  sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", messageId: "m1", content: { type: "text", text: "先想想这个问题" } });
  sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "read_file", kind: "other", status: "in_progress", rawInput: { path: "a.txt" } });
  sendUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", content: [] });
  sendUpdate(sid, { sessionUpdate: "usage_update", used: 1234, size: 128000 });
  sendUpdate(sid, { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "这是本轮回复正文" } });

  const permId = ++serverReqSeq;
  activePrompt.waitingPerm = true;
  activePrompt.permId = permId;
  out({
    jsonrpc: "2.0", id: permId, method: "session/request_permission",
    params: {
      sessionId: sid,
      toolCall: { toolCallId: "tc-1" },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  });
}

function handlePermissionResult(id, result) {
  if (!activePrompt || activePrompt.permId !== id) return;
  activePrompt.waitingPerm = false;
  activePrompt.permId = null;
  const outcome = (result && result.outcome) || {};
  if (outcome.outcome === "cancelled") {
    finishPrompt("cancelled");
    return;
  }
  log({ method: "permission-choice", optionId: outcome.optionId });
  finishPrompt("end_turn");
}

function handle(msg) {
  log({ method: msg.method, id: msg.id, params: msg.params });

  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: 1,
      agentInfo: { name: "mock-acp", version: "0.0.1" },
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {}, list: {}, resume: {} },
      },
      authMethods: [],
    });
    return;
  }

  if (msg.method === "session/new") {
    const p = msg.params || {};
    const sid = "mock-sess-" + (sessions.size + 1) + "-" + Date.now().toString(36);
    sessions.set(sid, p.cwd);
    saveSessions(Object.fromEntries(sessions));
    reply(msg.id, { sessionId: sid, configOptions: configOptions() });
    return;
  }

  if (msg.method === "session/resume") {
    const p = msg.params || {};
    if (!sessions.has(p.sessionId)) {
      replyError(msg.id, "session is not resumable: " + p.sessionId);
      return;
    }
    if (sessions.get(p.sessionId) !== p.cwd) {
      replyError(msg.id, "session cwd does not match: " + p.cwd);
      return;
    }
    reply(msg.id, { configOptions: configOptions() });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const p = msg.params || {};
    if (!sessions.has(p.sessionId)) {
      replyError(msg.id, "session not found: " + p.sessionId);
      return;
    }
    if (p.configId === "model") curModel = String(p.value);
    else if (p.configId === "reasoning_effort") curEffort = String(p.value);
    else {
      replyError(msg.id, "unknown configId: " + p.configId);
      return;
    }
    reply(msg.id, { configOptions: configOptions() });
    return;
  }

  if (msg.method === "session/prompt") {
    handlePrompt(msg);
    return;
  }

  if (msg.method === "session/cancel") {
    if (activePrompt) {
      activePrompt.cancelled = true;
      finishPrompt("cancelled");
    }
    return;
  }

  if (msg.method === "session/close") {
    // 真实服务端 close 只释放活动会话，持久化数据保留可 resume，所以这里不删。
    reply(msg.id, {});
    setTimeout(() => process.exit(0), 30);
    return;
  }

  if (msg.id !== undefined && msg.method === undefined) {
    handlePermissionResult(msg.id, msg.result);
    return;
  }

  if (msg.id !== undefined) {
    replyError(msg.id, "Method not found: " + msg.method);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    return;
  }
  handle(msg);
});
rl.on("close", () => process.exit(0));