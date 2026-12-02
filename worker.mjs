#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { jobPaths, readState, patchState, ensureDir, atomicWrite } from "./lib/jobs.mjs";
import { appendEvent } from "./lib/events.mjs";

const jobDir = path.resolve(process.argv[2]);
if (!jobDir) {
  console.error("用法: node worker.mjs <jobDir>");
  process.exit(2);
}
const P = jobPaths(jobDir);
function appendStderr(msg) {
  try {
    ensureDir(P.logs);
    fs.appendFileSync(P.stderr, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch {}
}

const state0 = readState(jobDir);
if (!state0) {
  const msg = "不是有效 job 目录: " + jobDir;
  appendStderr(msg);
  console.error(msg);
  process.exit(2);
}

/** seq 由 worker 独占，避免多写者冲突。PROGRESS 高频流下节流刷新 state.seq，关键事件立即落盘。 */
let seq = state0.seq ?? 0;
let lastSeqFlushAt = 0;
let closing = false;
function emit(type, data = {}) {
  seq += 1;
  appendEvent(jobDir, seq, type, data);
  const now = Date.now();
  if (type !== "PROGRESS" || now - lastSeqFlushAt >= 1000) {
    lastSeqFlushAt = now;
    patchState(jobDir, { seq });
  }
  if (type === "TURN_DONE" && typeof data.text === "string" && data.text) {
    const n = countReplies() + 1;
    atomicWrite(path.join(P.replies, String(n).padStart(4, "0") + ".md"), data.text);
  }
}
function countReplies() {
  try {
    return fs.readdirSync(P.replies).filter((f) => /^\d{4}\.md$/.test(f)).length;
  } catch {
    return 0;
  }
}
function readPrompt() {
  try { return fs.readFileSync(P.prompt, "utf8"); } catch { return ""; }
}

const agent = state0.agent;
const driverMap = {
  fake: "./lib/drivers/fake.mjs",
  dsh: "./lib/drivers/dsh.mjs",
  "dsh-acp": "./lib/drivers/dsh-acp.mjs",
};
const rel = driverMap[agent];
if (!rel) {
  emit("EXIT", { reason: "未知执行方：" + agent + "（可用：" + Object.keys(driverMap).join(", ") + "）", expected: false });
  patchState(jobDir, { status: "failed", seq });
  process.exit(3);
}

function fatalShutdown(reason) {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  emit("EXIT", { reason: reason || "执行方意外退出", expected: false });
  patchState(jobDir, { status: "failed", workerPid: null, seq });
  process.exit(1);
}

let driver;
try {
  const mod = await import(new URL(rel, import.meta.url).href);
  driver = mod.create({ jobDir, prompt: readPrompt(), emit, state: state0, onFatal: fatalShutdown });
} catch (e) {
  emit("EXIT", { reason: "载入 driver 失败：" + e.message, expected: false });
  patchState(jobDir, { status: "failed", seq });
  process.exit(3);
}

patchState(jobDir, { status: "running", workerPid: process.pid, seq });

let sessionId = null;
try {
  const r = await driver.start();
  sessionId = r?.sessionId ?? null;
  patchState(jobDir, { agentSessionId: sessionId, seq });
} catch (e) {
  emit("ERROR", { message: "启动失败：" + e.message });
  emit("EXIT", { reason: "执行方启动失败", expected: false });
  patchState(jobDir, { status: "failed", seq });
  process.exit(1);
}

const promptText = readPrompt();
const autoDeliver = !state0.forceManual && !state0.resumeSessionId;
if (promptText.trim() && !state0.resumeSessionId) {
  if (autoDeliver) {
    try {
      const via = (await driver.send(promptText))?.via ?? "turn";
      emit("SENT", { kind: "prompt", via, bytes: promptText.length });
    } catch (e) {
      emit("ERROR", { message: "首轮投递失败：" + e.message });
    }
  } else {
    atomicWrite(path.join(P.inbox, "pending-prompt.md"), promptText);
    emit("INFO", { message: "任务书已停在 inbox/pending-prompt.md，未自动投递，执行 approve 才发出", awaiting: "approve" });
  }
}

const timer = setInterval(pump, 300);

async function pump() {
  let files = [];
  try {
    files = fs.readdirSync(P.inbox).filter((f) => f.endsWith(".cmd.json")).sort();
  } catch {
    return;
  }
  for (const f of files) {
    const full = path.join(P.inbox, f);
    let cmd;
    try { cmd = JSON.parse(fs.readFileSync(full, "utf8")); } catch { continue; }
    try { fs.unlinkSync(full); } catch {}
    if (await handle(cmd)) return;
  }
}

async function handle(cmd) {
  switch (cmd.cmd) {
    case "approve": {
      const f = path.join(P.inbox, "pending-prompt.md");
      if (!fs.existsSync(f)) { emit("INFO", { message: "没有待发任务书" }); return false; }
      const text = fs.readFileSync(f, "utf8");
      let via = "turn";
      try {
        via = (await driver.send(text))?.via ?? "turn";
      } catch (e) {
        emit("ERROR", { message: "放行投递失败：" + (e?.message ?? String(e)) });
      }
      emit("SENT", { kind: "prompt", via, approved: true });
      try { fs.unlinkSync(f); } catch {}
      return false;
    }
    case "send": {
      let via = "turn";
      try {
        via = (await driver.send(cmd.text))?.via ?? "turn";
      } catch (e) {
        emit("ERROR", { message: "投递失败：" + (e?.message ?? String(e)) });
      }
      emit("SENT", { kind: "message", via });
      return false;
    }
    case "answer": {
      await driver.answer(cmd.n, cmd.text, cmd.questions);
      emit("SENT", { kind: "answer", n: cmd.n });
      return false;
    }
    case "interrupt": {
      await driver.interrupt();
      emit("INFO", { message: "已请求打断" });
      return false;
    }
    case "exit": {
      await shutdown("收到 exit 指令");
      return true;
    }
    default:
      emit("INFO", { message: "未知指令 " + cmd.cmd });
      return false;
  }
}

async function shutdown(reason) {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  try { await driver?.close?.(); } catch {}
  emit("EXIT", { reason, expected: true });
  patchState(jobDir, { status: "closed", workerPid: null, seq });
  process.exit(0);
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { shutdown("worker 收到 " + sig); });
}
process.on("uncaughtException", (e) => {
  appendStderr("uncaughtException: " + (e?.stack || e?.message || e));
  emit("ERROR", { message: "worker 异常：" + e.message });
  emit("EXIT", { reason: "worker 未捕获异常", expected: false });
  patchState(jobDir, { status: "failed", workerPid: null, seq });
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  const msg = e instanceof Error ? (e.stack || e.message) : String(e);
  appendStderr("unhandledRejection: " + msg);
});
