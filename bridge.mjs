#!/usr/bin/env node
/**
 * dsh-agy-bridge —— 让 Antigravity 派活给 DSH 的门铃式 CLI。
 *
 * 与 MCP 路的区别：
 *   MCP      = 一次工具调用，阻塞等结果，中途不可交互
 *   本工具   = 拉起一个后台 job，事件流回传，可追问、可打断、可并行
 *
 * Windows 原生：不读 /proc，存活判定走 process.kill(pid, 0)，杀树走 taskkill /T。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { jobPaths, initJob, readState, patchState, workerAlive, listJobs, ensureDir, atomicWrite } from "./lib/jobs.mjs";
import { takeNewEvents, readAllEvents, pendingQuestions, writeCursor } from "./lib/events.mjs";
import { discoverDsh } from "./lib/drivers/dsh.mjs";

const SELF = fileURLToPath(import.meta.url);
const WORKER = path.join(path.dirname(SELF), "worker.mjs");
const AGENTS = ["fake", "dsh", "dsh-acp"];

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  const bools = new Set(["help", "force-manual", "json", "auto-approve", "any"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (bools.has(key)) { opt[key] = true; continue; }
      const v = argv[++i];
      if (v === undefined) throw new Error("--" + key + " 缺少取值");
      opt[key] = v;
    } else {
      pos.push(a);
    }
  }
  return { pos, opt };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const require0 = (pos, i, what) => {
  if (!pos[i]) throw new Error("缺少参数 " + what);
  return pos[i];
};

function renderEvent(e) {
  const ts = new Date(e.t).toISOString().slice(11, 19);
  switch (e.type) {
    case "READY":
      return "[" + ts + "] READY agent=" + e.agent + " mode=" + (e.mode ?? "-") + " " + (e.note ?? "");
    case "QUESTION": {
      const qs = (e.questions ?? []).map((q, i) => "  " + (i + 1) + ") " + (q.header ? "[" + q.header + "] " : "") + q.question + " (id=" + q.id + ")").join("\n");
      return "[" + ts + "] QUESTION n=" + e.n + " " + (e.text ?? "") + "\n" + qs;
    }
    case "TURN_DONE":
      return "[" + ts + "] TURN_DONE status=" + e.status + " " + (e.details ?? "") + "\n--- 本轮回复 ---\n" + (e.text ?? "") + "\n---------------";
    case "ERROR":
      return "[" + ts + "] ERROR " + (e.message ?? "");
    case "EXIT":
      return "[" + ts + "] EXIT expected=" + e.expected + " " + (e.reason ?? "");
    case "SENT":
      return "[" + ts + "] SENT kind=" + e.kind + " via=" + (e.via ?? "-") + (e.n ? " n=" + e.n : "");
    case "INFO":
      return "[" + ts + "] INFO " + (e.message ?? "");
    case "PROGRESS": {
      const k = e.kind;
      if (k === "thought") return "[" + ts + "] 思考    " + short(e.text, 120);
      if (k === "message") return "[" + ts + "] 消息    " + short(e.text, 120);
      if (k === "tool_start") return "[" + ts + "] 工具开始 " + (e.title ?? e.toolCallId ?? "-");
      if (k === "tool_end") return "[" + ts + "] 工具完成 " + (e.status ?? "-") + "  " + (e.toolCallId ?? "");
      if (k === "usage") return "[" + ts + "] 用量    " + (e.used ?? "?") + "/" + (e.size ?? "?") + "  " + pct(e.used, e.size);
      return "[" + ts + "] PROGRESS " + JSON.stringify(e);
    }
    default:
      return "[" + ts + "] " + e.type + " " + JSON.stringify(e);
  }
}

function writeCmd(jobDir, cmd) {
  const dir = jobPaths(jobDir).inbox;
  ensureDir(dir);
  const f = path.join(dir, Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".cmd.json");
  atomicWrite(f, JSON.stringify(cmd));
  return f;
}

function jobDirArg() {
  return path.resolve(require0(pos, 0, "<jobDir>"));
}

function usage(code) {
  console.log(
    [
      "dsh-agy-bridge —— 让 Antigravity 派活给 DSH",
      "",
      "用法:",
      "  bridge.mjs start <jobDir> --agent <fake|dsh|dsh-acp> --cwd <绝对路径>",
      "                    [--timeout <秒，默认 1800>] [--name <会话名>]",
      "                    [--mode acp|headless]  （acp 等价于 --agent dsh-acp）",
      "                    [--model <模型名>] [--effort <off|low|high|max>] [--auto-approve]",
      "                    (--prompt-file <文件> | --prompt \"<文字>\") [--wait-start <秒>]",
      "  bridge.mjs wait <jobDir> [--timeout <秒>]     挂门铃，等新事件",
      "  bridge.mjs resume <jobDir> [--wait-start <秒>] 接回上次的 ACP 会话",
      "  bridge.mjs progress <jobDir> [条数]           看思考/工具/用量（默认 40 条）",
      "  bridge.mjs status <jobDir>                    会话号、配置、存活、未答问题",
      "  bridge.mjs send <jobDir> \"<文字>\"             派下一步 / 追问",
      "  bridge.mjs answer <jobDir> <n> \"<答案>\"       回答执行方的 QUESTION",
      "  bridge.mjs approve <jobDir>                   放行停在 inbox 的待发任务书",
      "  bridge.mjs interrupt <jobDir>                 打断当前轮（ACP 发 session/cancel，headless 杀进程树）",
      "  bridge.mjs exit <jobDir>                      关闭 worker",
      "  bridge.mjs list [父目录]                      列出所有 job",
      "  bridge.mjs doctor                             自检 DSH 入口与环境",
      "",
      "事件: READY / PROGRESS / QUESTION / TURN_DONE / ERROR / EXIT / SENT / INFO",
    ].join("\n")
  );
  process.exit(code);
}

const cmd = process.argv[2];
const { pos, opt } = parseArgs(process.argv.slice(3));

try {
  await main();
} catch (e) {
  console.error("错误: " + e.message);
  process.exit(1);
}

async function main() {
  switch (cmd) {
    case "start": return start();
    case "send": return simple({ cmd: "send", text: require0(pos, 1, "<文字>") });
    case "answer": return answer();
    case "approve": return simple({ cmd: "approve" });
    case "interrupt": return simple({ cmd: "interrupt" });
    case "exit": return simple({ cmd: "exit" });
    case "wait": return wait();
    case "resume": return resume();
    case "progress": return progress();
    case "status": return status();
    case "list": return list();
    case "doctor": return doctor();
    case undefined:
    case "help":
    case "--help":
      return usage(0);
    default:
      console.error("未知子命令: " + cmd);
      return usage(2);
  }
}

function quoteWinArg(s) {
  const str = String(s);
  if (!/[\s"&|<>^()]/.test(str)) return str;
  return '"' + str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1") + '"';
}

/**
 * Windows 下 Antigravity run_command 会把子进程放进带 KILL_ON_JOB_CLOSE 的 Job Object，
 * 普通 detached spawn 会在命令退出时被一并杀掉。通过 WMI Win32_Process.Create 拉起可脱离 Job Object；
 * 若 WMI 不可用再回退到 detached spawn。
 */
export function spawnWorker(jobDir, stderrPath, { noWmi = process.env.DSH_NO_WMI === "1" } = {}) {
  const cmdLine = [process.execPath, WORKER, jobDir].map(quoteWinArg).join(" ");
  if (process.platform === "win32" && !noWmi) {
    try {
      const ps = [
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        "$envVars = [string[]](Get-ChildItem Env: | ForEach-Object { \"$($_.Name)=$($_.Value)\" })",
        "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = $envVars }",
        `$cmd = ${JSON.stringify(cmdLine)}`,
        `$cwd = ${JSON.stringify(jobDir)}`,
        "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $cwd; ProcessStartupInformation = $si }",
        "if ($r.ReturnValue -ne 0 -or -not $r.ProcessId) { throw ('Win32_Process.Create rc=' + $r.ReturnValue) }",
        "Write-Output $r.ProcessId",
      ].join("\n");
      const encoded = Buffer.from(ps, "utf16le").toString("base64");
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { encoding: "utf8", windowsHide: true, timeout: 10000 }
      );
      const pid = Number(String(out).trim());
      if (Number.isInteger(pid) && pid > 0) return { pid, method: "wmi" };
    } catch {
      /* WMI 不可用时回退到 detached spawn */
    }
  }
  const outFd = fs.openSync(stderrPath, "a");
  try {
    const child = spawn(process.execPath, [WORKER, jobDir], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", outFd, outFd],
      env: { ...process.env },
    });
    child.unref();
    return { pid: child.pid, method: "spawn" };
  } finally {
    try { fs.closeSync(outFd); } catch {}
  }
}

async function start() {
  const jobDir = jobDirArg();
  let agent = opt.agent ?? "dsh";
  const mode = opt.mode ?? null;
  if (mode !== null && mode !== "acp" && mode !== "headless") {
    throw new Error("--mode 只认 acp 或 headless");
  }
  if (mode === "acp" && (agent === "dsh" || agent === "dsh-acp")) agent = "dsh-acp";
  if (mode === "headless" && agent === "dsh-acp") agent = "dsh";
  if (!AGENTS.includes(agent)) throw new Error("未知执行方 " + agent + "（可用：" + AGENTS.join(", ") + "）");
  const cwd = path.resolve(opt.cwd ?? process.cwd());
  const prompt = opt["prompt-file"]
    ? fs.readFileSync(path.resolve(opt["prompt-file"]), "utf8")
    : (opt.prompt ?? "");

  initJob(jobDir, {
    agent,
    cwd,
    sandbox: "n/a",
    name: opt.name,
    prompt,
    forceManual: !!opt["force-manual"],
  });
  const extra = {};
  if (opt.timeout) extra.timeoutMs = Number(opt.timeout);
  if (agent === "dsh-acp") {
    if (opt.model) extra.model = opt.model;
    if (opt.effort) extra.effort = opt.effort;
    if (opt["auto-approve"]) extra.autoApprove = true;
  }
  if (Object.keys(extra).length) patchState(jobDir, extra);

  const P = jobPaths(jobDir);
  const { pid } = spawnWorker(P.root, P.stderr);
  const cur = readState(jobDir);
  if (cur && cur.status === "starting" && !cur.workerPid) {
    patchState(jobDir, { workerPid: pid });
  }

  console.log("已启动 job=" + P.root + " agent=" + agent + " workerPid=" + pid);
  if (opt.timeout) console.log("超时: " + opt.timeout + "s");

  await waitForStart(jobDir, Number(opt["wait-start"] ?? 20));
}

/**
 * start 与 resume 共用的开跑等待。
 * start 要等到真正有事发生（QUESTION/TURN_DONE/EXIT）；
 * resume 只关心会话是否接回来，撞到 READY 就够，不用干等到超时。
 */
async function waitForStart(jobDir, seconds, stopOnReady) {
  const budget = seconds * 1000;
  const t0 = Date.now();
  while (Date.now() - t0 < budget) {
    const { fresh } = takeNewEvents(jobDir);
    if (fresh.length) {
      for (const e of fresh) console.log(renderEvent(e));
      const done = fresh.some(
        (e) => ["QUESTION", "TURN_DONE", "EXIT"].includes(e.type) || (stopOnReady && e.type === "READY")
      );
      if (done) return;
    }
    await sleep(200);
  }
  console.log("（" + seconds + "s 内没有等到 QUESTION/TURN_DONE/EXIT，用 wait 继续挂门铃）");
}

/** 用已保存的 ACP sessionId 重新拉起 worker，接回原会话。 */
async function resume() {
  const jobDir = jobDirArg();
  const st = readState(jobDir);
  if (!st) throw new Error("不是 job 目录: " + jobDir);
  if (st.agent !== "dsh-acp") {
    throw new Error("该 job 的执行方是 " + st.agent + "，只有 dsh-acp 支持 resume");
  }
  if (!st.agentSessionId) {
    throw new Error("该 job 还没建立过 ACP 会话（agentSessionId 为空），无法 resume");
  }
  if (workerAlive(jobDir)) {
    throw new Error("worker 仍在运行（pid=" + st.workerPid + "），它已经持有会话，先 exit 再 resume");
  }
  // 保留 prompt.md 供面板与事后核查；worker 见到 resumeSessionId 时不会重投首轮任务书。
  patchState(jobDir, { status: "starting", resumeSessionId: st.agentSessionId, workerPid: null });
  // 把游标推到当前末尾，否则 waitForStart 会立刻撞上上次 exit 留下的 EXIT 直接返回。
  writeCursor(jobDir, readAllEvents(jobDir).length);
  const P = jobPaths(jobDir);
  const { pid } = spawnWorker(P.root, P.stderr);
  const cur = readState(jobDir);
  if (cur && cur.status === "starting" && !cur.workerPid) patchState(jobDir, { workerPid: pid });
  console.log("已重启 job=" + P.root + " workerPid=" + pid);
  console.log("接回会话: " + st.agentSessionId + "  cwd=" + st.cwd);
  await waitForStart(jobDir, Number(opt["wait-start"] ?? 20), true);
}

/** 只读地展示进展流：思考、工具、用量，不动游标不写事件。 */
function progress() {
  const jobDir = jobDirArg();
  const limit = Number(pos[1] ?? 40);
  if (!Number.isInteger(limit) || limit <= 0) throw new Error("条数需为正整数");
  const all = readAllEvents(jobDir);
  const keep = new Set(["READY", "PROGRESS", "QUESTION", "TURN_DONE", "ERROR"]);
  const picked = all.filter((e) => keep.has(e.type));
  const tail = picked.slice(-limit);
  if (!tail.length) return console.log("（这个 job 还没有进展事件）");
  for (const e of tail) console.log(renderEvent(e));
}

function short(s, n) {
  const t = String(s === undefined || s === null ? "" : s).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

function pct(used, size) {
  const u = Number(used);
  const s = Number(size);
  if (!Number.isFinite(u) || !Number.isFinite(s) || s <= 0) return "";
  return "(" + Math.round((u / s) * 1000) / 10 + "%)";
}

function simple(payload) {
  const jobDir = jobDirArg();
  const st = readState(jobDir);
  if (!st) throw new Error("不是 job 目录: " + jobDir);
  if (!workerAlive(jobDir)) throw new Error("worker 已不在运行（status=" + st.status + "），先 status 确认");
  writeCmd(jobDir, payload);
  console.log("已提交 " + payload.cmd + " 到 inbox");
}

function answer() {
  const jobDir = jobDirArg();
  const n = Number(require0(pos, 1, "<问题编号>"));
  const text = require0(pos, 2, "<答案>");
  if (!Number.isInteger(n) || n <= 0) throw new Error("问题编号必须是正整数");
  const st = readState(jobDir);
  if (!st) throw new Error("不是 job 目录: " + jobDir);
  if (!workerAlive(jobDir)) throw new Error("worker 已不在运行（status=" + st.status + "）");
  const q = pendingQuestions(jobDir).find((x) => x.n === n);
  writeCmd(jobDir, { cmd: "answer", n, text, questions: q?.questions });
  console.log("已提交答案 n=" + n);
}

async function wait() {
  const jobDir = jobDirArg();
  const timeout = opt.timeout === undefined ? null : Number(opt.timeout);
  if (timeout !== null && !(timeout > 0)) throw new Error("--timeout 需为正数");
  const deadline = timeout === null ? Infinity : Date.now() + timeout * 1000;
  const doorbell = new Set(["QUESTION", "TURN_DONE", "ERROR", "EXIT"]);

  for (;;) {
    const { fresh } = takeNewEvents(jobDir);
    if (fresh.length) {
      for (const e of fresh) console.log(renderEvent(e));
      if (opt.any || fresh.some((e) => doorbell.has(e.type))) return;
    }
    const st = readState(jobDir);
    if (st && st.status !== "running" && st.status !== "starting") {
      console.log("NO_EVENT job 已不在运行（status=" + st.status + "）");
      return;
    }
    if (Date.now() >= deadline) {
      console.log("NO_EVENT timeout=" + timeout);
      return;
    }
    await sleep(250);
  }
}

function status() {
  const jobDir = jobDirArg();
  const st = readState(jobDir);
  if (!st) throw new Error("不是 job 目录: " + jobDir);
  const all = readAllEvents(jobDir);
  const qs = pendingQuestions(jobDir);
  console.log("job      : " + st.jobId);
  console.log("目录     : " + jobPaths(jobDir).root);
  console.log("执行方   : " + st.agent + (st.timeoutMs ? "  timeout=" + st.timeoutMs + "s" : ""));
  console.log("工作目录 : " + st.cwd);
  console.log("状态     : " + st.status + "  worker=" + (st.workerPid ?? "-") + " 存活=" + workerAlive(jobDir));
  console.log("会话号   : " + (st.agentSessionId ?? "-"));
  console.log("事件数   : " + all.length);
  console.log("未答问题 : " + (qs.length ? qs.map((q) => "#" + q.n).join(" ") : "无"));
  console.log("--- 最近 5 条 ---");
  for (const e of all.slice(-5)) console.log(renderEvent(e));
}

function list() {
  const parent = path.resolve(pos[0] ?? path.join(process.cwd(), "jobs"));
  const jobs = listJobs(parent);
  if (!jobs.length) return console.log("（" + parent + " 下没有 job）");
  for (const j of jobs) {
    console.log((j.alive ? "●" : "○") + " " + j.jobId + "  agent=" + j.agent + "  status=" + j.status + "  seq=" + (j.seq ?? 0));
  }
}

function doctor() {
  console.log("node     : " + process.version);
  console.log("平台     : " + process.platform + " " + process.arch);
  console.log("执行方   : " + AGENTS.join(", "));
  try {
    const t = discoverDsh(process.env);
    console.log("DSH 入口 : " + t.kind + "（" + t.note + "）");
    console.log("  exe    : " + t.exe);
    console.log("  cli    : " + t.cli);
    const exeOk = fs.existsSync(t.exe);
    // unpacked 时 cli 是真实文件；asar 形态下只能校验归档本身
    const cliOk = fs.existsSync(t.cli) || fs.existsSync(t.cli.split("app.asar")[0] + "app.asar");
    console.log("  校验   : exe=" + exeOk + " cli=" + cliOk);
    if (!exeOk || !cliOk) process.exitCode = 3;
  } catch (e) {
    console.log("DSH 入口 : 未找到");
    console.log("  " + e.message);
    process.exitCode = 3;
  }
  const parent = path.join(process.cwd(), "jobs");
  const jobs = listJobs(parent);
  console.log("jobs     : " + (jobs.length ? jobs.length + " 个（" + parent + "）" : "无"));
  for (const j of jobs) console.log("  " + (j.alive ? "●" : "○") + " " + j.jobId + " status=" + j.status);
}