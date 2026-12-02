import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { discoverDsh, killTree } from "./dsh.mjs";
import { readAllEvents } from "../events.mjs";

/**
 * L2：DSH 的 ACP v1 长连接驱动。
 *
 * 与 headless 驱动的区别：headless 一次 spawn 一个进程、stdout 收结果、进程即轮次；
 * 本驱动一个进程常驻，initialize 一次，sessionId 复用多轮，session/update 实时外流，
 * 权限请求可人工放行，断了能用 session/resume 接回。
 *
 * 协议面全部来自 @deepseek-ai/dsh-acp 的 src/index.ts 与 src/updates.ts（已实测握手）。
 * 零第三方依赖：JSON-RPC 层手写。
 */

const CLOSE_GRACE_MS = 3000;
const INIT_TIMEOUT_MS = 30000;
const SESSION_TIMEOUT_MS = 60000;
const CONFIG_TIMEOUT_MS = 30000;

const YES_RE = /^(allow|y|yes|1|同意|放行|可以|行)$/i;

function textOf(content) {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).join("");
  if (typeof content === "object" && content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  return "";
}

/** 配置项的 options 可能是分组结构，摊平成一维。 */
function flattenOptions(opt) {
  const out = [];
  for (const o of (opt && opt.options) || []) {
    if (Array.isArray(o.options)) {
      for (const v of o.options) out.push(v);
    } else {
      out.push(o);
    }
  }
  return out;
}

/**
 * 把 --model 的值解析成 ACP 认的 value。
 * 实测：model 的 value 是 JSON 数组字符串，如 ["deepseek-official","deepseek-v4-pro"]，
 * 而 name 是 DeepSeek-V4-Pro，两者对不上，所以必须双路查。
 */
function resolveModelValue(opt, want) {
  const flat = flattenOptions(opt);
  const w = String(want).trim();
  const lower = w.toLowerCase();
  for (const v of flat) {
    if (String(v.value) === w) return v.value;
  }
  for (const v of flat) {
    if (String(v.name).toLowerCase() === lower) return v.value;
  }
  const slash = /^([^/]+)\/(.+)$/.exec(w);
  if (slash) {
    const composed = JSON.stringify([slash[1], slash[2]]);
    for (const v of flat) {
      if (String(v.value) === composed) return v.value;
    }
  }
  for (const v of flat) {
    try {
      const arr = JSON.parse(String(v.value));
      if (Array.isArray(arr) && arr.length === 2 && String(arr[1]) === w) return v.value;
    } catch {
      /* 不是 JSON 数组的 value，跳过 */
    }
  }
  for (const v of flat) {
    if (String(v.name).toLowerCase().indexOf(lower) >= 0) return v.value;
  }
  return null;
}

function modelChoices(opt) {
  return flattenOptions(opt).map((v) => String(v.name) + " (" + String(v.value) + ")");
}

export function create({ jobDir, emit, state, onFatal }) {
  const cwd = (state && state.cwd) || process.cwd();
  const stderrLog = jobDir ? path.join(jobDir, "logs", "stderr.log") : null;
  const wantResume = (state && state.resumeSessionId) || null;
  const wantModel = (state && state.model) || null;
  const wantEffort = (state && state.effort) || null;
  const autoApprove = Boolean(state && state.autoApprove);

  let maxPrevQuestion = 0;
  if (jobDir) {
    for (const e of readAllEvents(jobDir)) {
      if (e.type === "QUESTION" && Number.isInteger(e.n) && e.n > maxPrevQuestion) {
        maxPrevQuestion = e.n;
      }
    }
  }

  let target = null;
  let child = null;
  let closed = false;
  let sessionId = null;
  let configOptions = [];
  let stdoutBuf = "";
  let nextId = 0;
  let inflight = null;
  let questionSeq = maxPrevQuestion;
  const pending = new Map();
  const pendingPerms = new Map();

  function appendStderr(text) {
    if (!stderrLog || !text) return;
    try {
      fs.mkdirSync(path.dirname(stderrLog), { recursive: true });
      fs.appendFileSync(stderrLog, text, "utf8");
    } catch {
      /* 日志写不进去不影响主流程 */
    }
  }

  function sendRaw(obj) {
    if (!child || !child.stdin || !child.stdin.writable) return false;
    try {
      child.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  function notify(method, params) {
    return sendRaw({ jsonrpc: "2.0", method: method, params: params });
  }

  function respond(id, result) {
    return sendRaw({ jsonrpc: "2.0", id: id, result: result });
  }

  function request(method, params, timeoutMs) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const entry = { resolve: resolve, reject: reject, method: method, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(new Error(method + " 超时（" + Math.round(timeoutMs / 1000) + " 秒）"));
        }, timeoutMs);
      }
      pending.set(id, entry);
      if (!sendRaw({ jsonrpc: "2.0", id: id, method: method, params: params })) {
        if (entry.timer) clearTimeout(entry.timer);
        pending.delete(id);
        reject(new Error("无法写入 ACP stdin，子进程可能已退出"));
      }
    });
  }

  function configOf(id) {
    for (const o of configOptions || []) {
      if (o && o.id === id) return o;
    }
    return null;
  }

  function onUpdate(u) {
    if (!u || typeof u !== "object") return;
    const kind = u.sessionUpdate;
    if (kind === "agent_thought_chunk") {
      const t = textOf(u.content);
      if (t) emit("PROGRESS", { kind: "thought", text: t });
      return;
    }
    if (kind === "agent_message_chunk") {
      const t = textOf(u.content);
      if (!t) return;
      if (inflight) inflight.buf += t;
      emit("PROGRESS", { kind: "message", text: t });
      return;
    }
    if (kind === "tool_call") {
      emit("PROGRESS", { kind: "tool_start", toolCallId: u.toolCallId, title: u.title, rawInput: u.rawInput });
      return;
    }
    if (kind === "tool_call_update") {
      emit("PROGRESS", { kind: "tool_end", toolCallId: u.toolCallId, status: u.status, content: u.content });
      return;
    }
    if (kind === "usage_update") {
      emit("PROGRESS", { kind: "usage", used: u.used, size: u.size });
      return;
    }
    if (kind === "config_option_update") {
      if (Array.isArray(u.configOptions)) configOptions = u.configOptions;
      emit("INFO", { message: "配置已更新", configOptions: u.configOptions });
      return;
    }
  }

  function onServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const p = msg.params || {};
      const toolCallId = (p.toolCall && p.toolCall.toolCallId) || "";
      let allowId = "allow-once";
      let rejectId = "reject-once";
      for (const o of p.options || []) {
        if (o.kind === "allow_once" || o.optionId === "allow-once") allowId = o.optionId;
        if (o.kind === "reject_once" || o.optionId === "reject-once") rejectId = o.optionId;
      }
      if (autoApprove) {
        respond(msg.id, { outcome: { outcome: "selected", optionId: allowId } });
        emit("INFO", { message: "已自动放行工具调用", toolCallId: toolCallId });
        return;
      }
      const n = ++questionSeq;
      pendingPerms.set(n, { rpcId: msg.id, toolCallId: toolCallId, allowId: allowId, rejectId: rejectId });
      emit("QUESTION", {
        n: n,
        text: "工具调用需要权限确认" + (toolCallId ? "（toolCallId=" + toolCallId + "）" : ""),
        questions: [{
          id: "permission",
          header: "权限确认",
          question: "是否放行这次工具调用？回复 allow / y / 1 / 同意 放行，其余一律拒绝",
        }],
      });
      return;
    }
    sendRaw({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
  }

  function onLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(entry.method + " 失败：" + String((msg.error && msg.error.message) || JSON.stringify(msg.error))));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === "string") {
      onServerRequest(msg);
      return;
    }

    if (typeof msg.method === "string") {
      if (msg.method === "session/update") {
        const p = msg.params || {};
        if (sessionId && p.sessionId && p.sessionId !== sessionId) return;
        onUpdate(p.update);
        return;
      }
      if (msg.method !== "$/progress") {
        emit("INFO", { message: "ACP 通知 " + msg.method });
      }
    }
  }

  function waitExit(ms) {
    return new Promise((resolve) => {
      if (!child || child.exitCode !== null) return resolve(true);
      const t = setTimeout(() => resolve(false), ms);
      child.once("close", () => {
        clearTimeout(t);
        resolve(true);
      });
    });
  }

  async function applyModel(want) {
    const opt = configOf("model");
    if (!want) return opt ? opt.currentValue : null;
    if (!opt) {
      emit("ERROR", { message: "该 ACP 会话没有 model 配置项，--model 未生效" });
      return null;
    }
    const value = resolveModelValue(opt, want);
    if (value === null) {
      const choices = modelChoices(opt);
      emit("ERROR", { message: "无法识别的模型：" + want, available: choices });
      throw new Error("未知模型：" + want + "（可选：" + choices.join("、") + "）");
    }
    const r = await request("session/set_config_option", { sessionId: sessionId, configId: "model", value: value }, CONFIG_TIMEOUT_MS);
    if (r && Array.isArray(r.configOptions)) configOptions = r.configOptions;
    return value;
  }

  async function applyEffort(want) {
    const opt = configOf("reasoning_effort");
    if (!want) return opt ? opt.currentValue : null;
    const allowed = flattenOptions(opt).map((v) => String(v.value));
    const w = String(want).trim().toLowerCase();
    if (!opt || allowed.indexOf(w) < 0) {
      emit("ERROR", { message: "无法识别的 effort：" + want, available: allowed });
      throw new Error("未知 effort：" + want + "（可选：" + (allowed.join("/") || "该会话不支持") + "）");
    }
    const r = await request("session/set_config_option", { sessionId: sessionId, configId: "reasoning_effort", value: w }, CONFIG_TIMEOUT_MS);
    if (r && Array.isArray(r.configOptions)) configOptions = r.configOptions;
    return w;
  }

  async function runPrompt(body) {
    const startedAt = inflight ? inflight.startedAt : Date.now();
    try {
      const r = await request("session/prompt", {
        sessionId: sessionId,
        prompt: [{ type: "text", text: body }],
      }, 0);
      const secs = Math.round((Date.now() - startedAt) / 100) / 10;
      const stopReason = (r && r.stopReason) || "unknown";
      const buf = inflight ? inflight.buf : "";
      inflight = null;
      const details = "profile=acp stopReason=" + stopReason + " duration=" + secs + "s";
      if (stopReason === "cancelled") {
        emit("TURN_DONE", { status: "interrupted", text: buf.trim() || "（本轮被取消，没有产出文本）", details: details });
      } else {
        emit("TURN_DONE", { status: "completed", text: buf.trim() || "（本轮无文本输出）", details: details });
      }
    } catch (e) {
      inflight = null;
      emit("ERROR", { message: "本轮失败：" + (e && e.message ? e.message : String(e)) });
    }
  }

  return {
    async start() {
      target = discoverDsh(process.env);
      const args = target.kind === "desktop"
        ? ["--expose-internals", target.cli, "--profile", "acp"]
        : [target.cli, "--profile", "acp"];
      const env = Object.assign({}, process.env);
      if (target.kind === "desktop") env.ELECTRON_RUN_AS_NODE = "1";

      child = spawn(target.exe, args, {
        cwd: cwd,
        env: env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      if (child.stdout && child.stdout.setEncoding) child.stdout.setEncoding("utf8");
      if (child.stderr && child.stderr.setEncoding) child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk;
        let i;
        while ((i = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, i);
          stdoutBuf = stdoutBuf.slice(i + 1);
          onLine(line);
        }
      });
      child.stderr.on("data", (d) => appendStderr(d));
      child.on("error", (e) => {
        emit("ERROR", { message: "ACP 子进程启动失败：" + e.message });
      });
      child.on("close", (code) => {
        if (closed) return;
        closed = true;
        for (const entry of pending.values()) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.reject(new Error("ACP 连接已关闭"));
        }
        pending.clear();
        pendingPerms.clear();
        if (inflight) {
          inflight = null;
          emit("ERROR", { message: "ACP 子进程在轮内退出（code=" + code + "）" });
        } else if (sessionId) {
          emit("ERROR", { message: "ACP 子进程意外退出（code=" + code + "）" });
        }
        if (sessionId && typeof onFatal === "function") {
          onFatal("ACP 子进程意外退出（code=" + code + "）");
        }
      });

      await request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "dsh-agy-bridge", version: "0.2.0" },
      }, INIT_TIMEOUT_MS);

      let resumed = false;
      if (wantResume) {
        const r = await request("session/resume", { sessionId: wantResume, cwd: cwd, mcpServers: [] }, SESSION_TIMEOUT_MS);
        sessionId = wantResume;
        configOptions = (r && r.configOptions) || [];
        resumed = true;
      } else {
        const r = await request("session/new", { cwd: cwd, mcpServers: [] }, SESSION_TIMEOUT_MS);
        sessionId = (r && r.sessionId) || null;
        configOptions = (r && r.configOptions) || [];
        if (!sessionId) throw new Error("session/new 没有返回 sessionId");
      }

      const appliedModel = await applyModel(wantModel);
      const appliedEffort = await applyEffort(wantEffort);

      emit("READY", {
        agent: "dsh-acp",
        mode: "acp",
        sessionId: sessionId,
        resumed: resumed,
        kind: target.kind,
        exe: target.exe,
        cli: target.cli,
        model: appliedModel,
        effort: appliedEffort,
        autoApprove: autoApprove,
        note: target.note,
      });

      return { sessionId: sessionId };
    },

    async send(text) {
      if (closed) {
        emit("ERROR", { message: "ACP driver 已关闭" });
        return { via: "closed" };
      }
      if (!sessionId) {
        emit("ERROR", { message: "ACP 会话未建立，无法投递" });
        return { via: "failed" };
      }
      if (inflight) {
        emit("ERROR", { message: "上一轮仍在执行，本次未投递（等 TURN_DONE 再发）" });
        return { via: "rejected" };
      }

      const body = String(text === undefined || text === null ? "" : text);
      inflight = { buf: "", startedAt: Date.now() };
      // 必须立刻返回：worker.mjs 在顶层 await send()，阻塞会让它的指令轮询停摆，
      // 权限就走不到 answer。headless 驱动同样是 void 出去的。
      void runPrompt(body);
      return { via: "acp" };
    },

    async answer(n, text) {
      const key = Number(n);
      const p = pendingPerms.get(key);
      if (!p) {
        emit("INFO", { message: "没有待答的权限请求 #" + key });
        return;
      }
      pendingPerms.delete(key);
      const yes = YES_RE.test(String(text === undefined || text === null ? "" : text).trim());
      respond(p.rpcId, { outcome: { outcome: "selected", optionId: yes ? p.allowId : p.rejectId } });
      emit("INFO", {
        message: "权限请求 #" + key + " 已" + (yes ? "放行" : "拒绝"),
        toolCallId: p.toolCallId,
      });
    },

    async interrupt() {
      if (!sessionId) return false;
      const ok = notify("session/cancel", { sessionId: sessionId });
      for (const p of pendingPerms.values()) {
        respond(p.rpcId, { outcome: { outcome: "cancelled" } });
      }
      pendingPerms.clear();
      return ok;
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const p of pendingPerms.values()) {
        respond(p.rpcId, { outcome: { outcome: "cancelled" } });
      }
      pendingPerms.clear();

      if (sessionId && child && child.stdin && child.stdin.writable) {
        try {
          await request("session/close", { sessionId: sessionId }, CLOSE_GRACE_MS);
        } catch {
          /* 关闭失败不阻塞退出 */
        }
      }
      try {
        if (child && child.stdin) child.stdin.end();
      } catch {
        /* stdin 可能已断 */
      }
      const exited = await waitExit(CLOSE_GRACE_MS);
      if (!exited && child && child.pid) await killTree(child.pid);
      closed = true;
    },
  };
}