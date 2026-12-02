#!/usr/bin/env node
/**
 * DSH 监看面板 sidecar 服务端。
 *
 * 双模：
 *   hosted    - Antigravity 托管，走官方 sidecar_sdk 的 SidecarApp，
 *               由 SDK 自己 listen 宿主指定的 ANTIGRAVITY_SIDECAR_WEB_PORT。
 *   standalone- 手动 node server.mjs，自己起 http（仅调试用）。
 *
 * 只读 jobs 目录，一切动作通过 bridge.mjs CLI 转发，绝不自己写 events.jsonl。
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FALLBACK_BRIDGE = fs.existsSync(path.resolve(__dirname, "..", "dsh-agy-bridge"))
  ? path.resolve(__dirname, "..", "dsh-agy-bridge")
  : path.join(os.homedir(), "dsh-agy-bridge");
const BRIDGE_ROOT = process.env.DSH_BRIDGE_ROOT || FALLBACK_BRIDGE;
const DEFAULT_CWD = process.env.DSH_DEFAULT_CWD || (fs.existsSync(path.dirname(BRIDGE_ROOT)) ? path.dirname(BRIDGE_ROOT) : os.homedir());
const JOBS_DIR = path.join(BRIDGE_ROOT, "jobs");
const ARCHIVE_DIR = path.join(BRIDGE_ROOT, "jobs-archive");
const BRIDGE_MJS = path.join(BRIDGE_ROOT, "bridge.mjs");
const HTML_PATH = path.join(__dirname, "index.html");
const SELF_PATH = fileURLToPath(import.meta.url);
const ACT_TIMEOUT_MS = 30000;
const FIRST_PAGE_EVENTS = 80;
const ACTIONS = new Set(["answer", "interrupt", "exit", "send", "resume"]);
const JOB_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const WATCHED = [SELF_PATH, HTML_PATH];

/* ================= 业务层 ================= */

const cache = new Map();

function listJobDirsIn(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && JOB_ID_RE.test(d.name))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function listJobDirs() {
  return listJobDirsIn(JOBS_DIR);
}

function resolveJobRoot(jobId, scope) {
  if (!JOB_ID_RE.test(String(jobId || ""))) return null;
  const base = scope === "archived" ? ARCHIVE_DIR : JOBS_DIR;
  const target = path.resolve(base, jobId);
  if (!target.startsWith(path.resolve(base) + path.sep)) return null;
  return target;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readEventLines(dir) {
  const file = path.join(dir, "events.jsonl");
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { count: 0, last: null, lines: [] };
  }
  const hit = cache.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.val;
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { count: 0, last: null, lines: [] };
  }
  const all = raw.split("\n");
  const complete = all.length - 1;
  const lines = [];
  for (let i = 0; i < complete; i++) {
    try {
      lines.push(JSON.parse(all[i]));
    } catch {
      lines.push(null);
    }
  }
  let last = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]) {
      last = lines[i];
      break;
    }
  }
  const val = { count: lines.length, last, lines };
  cache.set(file, { mtime: st.mtimeMs, size: st.size, val });
  return val;
}

function alive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function detectPhase(evLines, isAlive, status, stale) {
  if (!isAlive) {
    if (stale) return "stale";
    return status === "failed" ? "failed" : "closed";
  }
  const answered = new Set();
  for (let i = 0; i < evLines.length; i++) {
    const e = evLines[i];
    if (!e) continue;
    if (e.type === "SENT" && e.kind === "answer" && e.n != null) answered.add(e.n);
  }
  for (let i = evLines.length - 1; i >= 0; i--) {
    const e = evLines[i];
    if (!e) continue;
    if (e.type === "TURN_DONE" || e.type === "EXIT") return "idle";
    if (e.type === "QUESTION" && !answered.has(e.n)) return "waiting";
    if (e.type === "SENT" && (e.kind === "prompt" || e.kind === "message")) return "busy";
    if (e.type === "PROGRESS") return "busy";
  }
  return "idle";
}

function buildJobsIn(root, archived) {
  const jobs = [];
  for (const id of listJobDirsIn(root)) {
    const dir = path.join(root, id);
    const state = readJson(path.join(dir, "state.json")) || {};
    const ev = readEventLines(dir);
    const isAlive = !archived && alive(state.workerPid);
    const status = state.status || "unknown";
    const stale = !archived && !isAlive && (status === "running" || status === "starting");
    const startedAt = state.startedAt || state.createdAt || 0;
    const updatedAt = state.updatedAt || startedAt;
    const phase = archived ? (status === "failed" ? "failed" : "closed") : detectPhase(ev.lines, isAlive, status, stale);
    jobs.push({
      id,
      archived: Boolean(archived),
      agent: state.agent || "?",
      status,
      phase,
      stale,
      cwd: state.cwd || "",
      workerPid: state.workerPid || 0,
      sessionId: state.agentSessionId || "",
      model: state.model || "",
      timeoutMs: state.timeoutMs || 0,
      startedAt,
      updatedAt,
      alive: isAlive,
      eventCount: ev.count,
      lastEvent: ev.last,
    });
  }
  jobs.sort((a, b) => {
    if (a.alive !== b.alive) return a.alive ? -1 : 1;
    return (b.updatedAt || b.startedAt || 0) - (a.updatedAt || a.startedAt || 0);
  });
  return jobs;
}

function buildJobs() {
  return buildJobsIn(JOBS_DIR, false);
}

function readEventsSince(jobId, since, scope) {
  const dir = resolveJobRoot(jobId, scope);
  if (!dir) return { events: [], next: since, total: 0 };
  const ev = readEventLines(dir);
  const from = Math.max(0, Math.min(since, ev.count));
  const events = [];
  for (let i = from; i < ev.count; i++) {
    if (ev.lines[i]) events.push(Object.assign({ idx: i }, ev.lines[i]));
  }
  return { events, next: ev.count, total: ev.count };
}

function readReply(jobId, name, scope) {
  const dir = resolveJobRoot(jobId, scope);
  if (!dir) return null;
  if (!/^\d{1,4}\.md$/.test(String(name || ""))) return null;
  try {
    return fs.readFileSync(path.join(dir, "replies", name), "utf8");
  } catch {
    return null;
  }
}

function readTextCapped(file, maxBytes, fromTail) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return "";
    const raw = fs.readFileSync(file, "utf8");
    if (raw.length <= maxBytes) return raw;
    return fromTail ? "…（前面已截断）\n" + raw.slice(-maxBytes) : raw.slice(0, maxBytes) + "\n…（后面已截断）";
  } catch {
    return "";
  }
}

function invalidateCache(dir) {
  if (!dir) return;
  cache.delete(path.join(dir, "events.jsonl"));
}

function runBridge(action, jobId, extra) {
  return new Promise((resolve) => {
    if (!fs.existsSync(BRIDGE_MJS)) {
      resolve({ ok: false, error: "bridge.mjs 不存在: " + BRIDGE_MJS });
      return;
    }
    const args = [BRIDGE_MJS, action, path.join(JOBS_DIR, jobId)].concat(extra || []);
    execFile(
      process.execPath,
      args,
      { timeout: ACT_TIMEOUT_MS, windowsHide: true, cwd: BRIDGE_ROOT },
      (err, stdout, stderr) => {
        if (err && err.killed) {
          resolve({ ok: false, error: "bridge 调用超时 (" + ACT_TIMEOUT_MS + "ms)" });
          return;
        }
        if (err) {
          resolve({ ok: false, error: String(stderr || "").trim() || err.message, stdout: String(stdout || "") });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || ""), stderr: String(stderr || "") });
      },
    );
  });
}

/* ================= 接口 ================= */

function payloadSnapshot(query) {
  const q = query || {};
  const job = String(q.job || "");
  const scope = q.scope === "archived" ? "archived" : "active";
  let since = Number(q.since || "0");
  if (!Number.isFinite(since) || since < 0) since = 0;
  const jobs = buildJobs();
  const archivedDirs = listJobDirsIn(ARCHIVE_DIR);
  const archived = q.archived === "1" ? buildJobsIn(ARCHIVE_DIR, true) : undefined;
  let events = [];
  let next = since;
  const dir = resolveJobRoot(job, scope);
  if (dir) {
    const ev = readEventLines(dir);
    if (since === 0 && ev.count > FIRST_PAGE_EVENTS) since = ev.count - FIRST_PAGE_EVENTS;
    const r = readEventsSince(job, since, scope);
    events = r.events;
    next = r.next;
  }
  return {
    ok: true,
    jobs,
    archived,
    archivedCount: archivedDirs.length,
    job,
    scope,
    events,
    next,
    at: Date.now(),
    jobsDir: JOBS_DIR,
    jobsDirOk: fs.existsSync(JOBS_DIR),
    bridgeOk: fs.existsSync(BRIDGE_MJS),
    bridgeRoot: BRIDGE_ROOT,
    defaultCwd: DEFAULT_CWD,
  };
}

function payloadDetail(query) {
  const q = query || {};
  const job = String(q.job || "");
  const scope = q.scope === "archived" ? "archived" : "active";
  const dir = resolveJobRoot(job, scope);
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: "not found" };
  const prompt = readTextCapped(path.join(dir, "prompt.md"), 65536, false);
  const stderr = readTextCapped(path.join(dir, "logs", "stderr.log"), 32768, true);
  let replies = [];
  try {
    const repDir = path.join(dir, "replies");
    replies = fs
      .readdirSync(repDir)
      .filter((f) => /^\d{1,4}\.md$/.test(f))
      .sort()
      .map((name) => ({ name, text: readTextCapped(path.join(repDir, name), 65536, false) }));
  } catch {}
  return { ok: true, job, scope, prompt, stderr, replies };
}

async function payloadAct(data) {
  const d = data || {};
  const action = String(d.action || "");
  const jobId = String(d.jobId || "");
  if (!ACTIONS.has(action)) return { ok: false, error: "action not allowed: " + action };
  if (!JOB_ID_RE.test(jobId)) return { ok: false, error: "bad jobId" };
  let extra = Array.isArray(d.args) ? d.args.map((x) => String(x)) : [];
  if (action === "resume" && extra.length === 0) extra = ["--wait-start", "10"];
  return runBridge(action, jobId, extra);
}

function moveToArchive(id) {
  const src = resolveJobRoot(id, "active");
  if (!src || !fs.existsSync(src)) return { ok: false, error: "job 不存在" };
  const st = readJson(path.join(src, "state.json")) || {};
  if (alive(st.workerPid)) return { ok: false, error: "任务还在运行，先结束再归档" };
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  let dstName = id;
  let dst = path.join(ARCHIVE_DIR, dstName);
  if (fs.existsSync(dst)) {
    dstName = id + "-" + Date.now();
    dst = path.join(ARCHIVE_DIR, dstName);
  }
  fs.renameSync(src, dst);
  invalidateCache(src);
  return { ok: true, archivedId: dstName };
}

function restoreFromArchive(id) {
  const src = resolveJobRoot(id, "archived");
  if (!src || !fs.existsSync(src)) return { ok: false, error: "归档任务不存在" };
  let dstName = id;
  let dst = path.join(JOBS_DIR, dstName);
  if (fs.existsSync(dst)) {
    dstName = id + "-restored-" + Date.now();
    dst = path.join(JOBS_DIR, dstName);
  }
  fs.mkdirSync(JOBS_DIR, { recursive: true });
  fs.renameSync(src, dst);
  invalidateCache(src);
  return { ok: true, restoredId: dstName };
}

function patchStaleJob(dir) {
  const file = path.join(dir, "state.json");
  const st = readJson(file);
  if (!st || alive(st.workerPid)) return false;
  if (st.status !== "running" && st.status !== "starting") return false;
  const next = Object.assign({}, st, { status: "closed", workerPid: null, updatedAt: Date.now() });
  const tmp = file + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, file);
  return true;
}

function payloadManage(data) {
  const d = data || {};
  const action = String(d.action || "");
  const jobId = String(d.jobId || "");
  if (action === "archive") return moveToArchive(jobId);
  if (action === "unarchive") return restoreFromArchive(jobId);
  if (action === "delete" || action === "delete_archived") {
    const scope = action === "delete_archived" ? "archived" : "active";
    const dir = resolveJobRoot(jobId, scope);
    if (!dir || !fs.existsSync(dir)) return { ok: false, error: "任务不存在" };
    if (scope === "active") {
      const st = readJson(path.join(dir, "state.json")) || {};
      if (alive(st.workerPid)) return { ok: false, error: "任务还在运行，不能直接删除" };
    }
    fs.rmSync(dir, { recursive: true, force: true });
    invalidateCache(dir);
    return { ok: true, deleted: jobId };
  }
  if (action === "cleanup") {
    const mode = String(d.mode || "");
    let count = 0;
    if (mode === "fix_stale") {
      for (const id of listJobDirs()) {
        if (patchStaleJob(path.join(JOBS_DIR, id))) count++;
      }
      return { ok: true, mode, count };
    }
    if (mode === "archive_ended" || mode === "delete_ended") {
      for (const id of listJobDirs()) {
        const dir = path.join(JOBS_DIR, id);
        const st = readJson(path.join(dir, "state.json")) || {};
        if (alive(st.workerPid)) continue;
        if (mode === "archive_ended") {
          const r = moveToArchive(id);
          if (r.ok) count++;
        } else {
          fs.rmSync(dir, { recursive: true, force: true });
          invalidateCache(dir);
          count++;
        }
      }
      return { ok: true, mode, count };
    }
    return { ok: false, error: "unknown cleanup mode: " + mode };
  }
  return { ok: false, error: "manage action not allowed: " + action };
}

function runBridgeStart(data) {
  return new Promise((resolve) => {
    if (!fs.existsSync(BRIDGE_MJS)) {
      resolve({ ok: false, error: "bridge.mjs 不存在: " + BRIDGE_MJS });
      return;
    }
    const d = data || {};
    const prompt = String(d.prompt || "").trim();
    if (!prompt) {
      resolve({ ok: false, error: "任务内容不能为空" });
      return;
    }
    const cwd = path.resolve(String(d.cwd || DEFAULT_CWD));
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error("not dir");
    } catch {
      resolve({ ok: false, error: "工作目录不存在: " + cwd });
      return;
    }
    const now = new Date();
    const pad2 = (n) => (n < 10 ? "0" + n : String(n));
    const defId =
      "ui-" +
      pad2(now.getMonth() + 1) +
      pad2(now.getDate()) +
      "-" +
      pad2(now.getHours()) +
      pad2(now.getMinutes()) +
      pad2(now.getSeconds());
    const jobId = String(d.jobId || defId).trim();
    if (!JOB_ID_RE.test(jobId)) {
      resolve({ ok: false, error: "任务名仅支持字母/数字/._-，最长64位" });
      return;
    }
    const targetDir = path.join(JOBS_DIR, jobId);
    if (fs.existsSync(targetDir)) {
      resolve({ ok: false, error: "任务名已存在: " + jobId });
      return;
    }
    const tmpPrompt = path.join(os.tmpdir(), "dsh-mon-prompt-" + process.pid + "-" + Date.now() + ".md");
    fs.writeFileSync(tmpPrompt, prompt, "utf8");
    const args = [
      BRIDGE_MJS,
      "start",
      targetDir,
      "--agent",
      "dsh-acp",
      "--cwd",
      cwd,
      "--prompt-file",
      tmpPrompt,
      "--wait-start",
      "3",
    ];
    if (d.model) args.push("--model", String(d.model));
    if (d.effort) args.push("--effort", String(d.effort));
    if (d.autoApprove) args.push("--auto-approve");
    execFile(
      process.execPath,
      args,
      { timeout: ACT_TIMEOUT_MS, windowsHide: true, cwd: BRIDGE_ROOT },
      (err, stdout, stderr) => {
        try { fs.unlinkSync(tmpPrompt); } catch {}
        if (err) {
          resolve({ ok: false, error: String(stderr || "").trim() || err.message, stdout: String(stdout || "") });
          return;
        }
        resolve({ ok: true, jobId, stdout: String(stdout || "") });
      },
    );
  });
}

function payloadReply(data) {
  const d = data || {};
  const text = readReply(d.job, d.name, d.scope);
  if (text === null) return { ok: false, error: "not found" };
  return { ok: true, text };
}

function payloadHealth() {
  return {
    ok: true,
    bridgeRoot: BRIDGE_ROOT,
    jobsDir: JOBS_DIR,
    jobsDirOk: fs.existsSync(JOBS_DIR),
    bridgeOk: fs.existsSync(BRIDGE_MJS),
    jobCount: listJobDirs().length,
    uptimeMs: Math.round(process.uptime() * 1000),
    env: {
      webPort: process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || "",
      hasLsAddr: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
      hasCsrf: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
      hasUiToken: Boolean(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN),
      conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "",
      projectId: process.env.ANTIGRAVITY_PROJECT_ID || "",
      agentapiExe: process.env.ANTIGRAVITY_AGENTAPI_EXE || "",
    },
  };
}

function payloadProbe(data) {
  return new Promise((resolve) => {
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE || "agentapi";
    const convId = String((data && data.conversationId) || "");
    const args = convId ? ["get-conversation-metadata", convId] : [];
    execFile(
      exe,
      args,
      { timeout: 10000, windowsHide: true, env: process.env },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          exe,
          args,
          lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || "",
          hasCsrf: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
          exitCode: err && typeof err.code === "number" ? err.code : 0,
          signal: err && err.signal ? String(err.signal) : "",
          stdout: String(stdout || "").slice(0, 2500),
          stderr: String(stderr || "").slice(0, 2500),
          error: err ? String(err.message || "") : "",
        });
      },
    );
  });
}

/* ================= SDK 探测 ================= */

async function loadSdk() {
  try {
    const m = await import("sidecar_sdk");
    if (m && m.SidecarApp) return m;
  } catch {}
  const candidates = [
    path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "index.mjs"),
    path.join(os.homedir(), ".gemini", "config", "node_modules", "sidecar_sdk", "index.mjs"),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const m = await import(pathToFileURL(p).href);
      if (m && m.SidecarApp) return m;
    } catch {}
  }
  return null;
}

function canHost() {
  return Boolean(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
      process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN &&
      process.env.ANTIGRAVITY_LS_ADDRESS &&
      process.env.ANTIGRAVITY_CSRF_TOKEN,
  );
}

/* ================= 自动重启（改文件即生效） ================= */

function sig() {
  return WATCHED.map((p) => {
    try {
      return fs.statSync(p).mtimeMs;
    } catch {
      return 0;
    }
  }).join("|");
}

function armAutoReload() {
  const boot = sig();
  const t = setInterval(() => {
    const now = sig();
    if (now !== boot && !now.split("|").includes("0")) {
      clearInterval(t);
      console.log("[dsh-monitor] 检测到文件变更，退出以便宿主重启（restart_policy=always）");
      setTimeout(() => process.exit(0), 120);
    }
  }, 2500);
  t.unref();
}

/* ================= 启动 ================= */

async function main() {
  const sdk = await loadSdk();
  const hosted = Boolean(sdk && sdk.SidecarApp && canHost());

  console.log("[dsh-monitor] bridge root : " + BRIDGE_ROOT);
  console.log("[dsh-monitor] jobs dir    : " + JOBS_DIR + (fs.existsSync(JOBS_DIR) ? "" : "  (不存在，面板显示引导)"));
  console.log("[dsh-monitor] sdk         : " + (sdk ? "loaded" : "not found") + "  host-env=" + canHost() + "  hosted=" + hosted);

  armAutoReload();

  if (hosted) {
    const app = new sdk.SidecarApp();
    app.page("/", () => fs.readFileSync(HTML_PATH, "utf8"));
    app.page("/index.html", () => fs.readFileSync(HTML_PATH, "utf8"));
    app.api("/api/snapshot", (data) => payloadSnapshot(data), "GET");
    app.api("/api/detail", (data) => payloadDetail(data), "GET");
    app.api("/api/reply", (data) => payloadReply(data), "GET");
    app.api("/api/health", () => payloadHealth(), "GET");
    app.api("/api/probe", (data) => payloadProbe(data), "GET");
    app.api("/api/act", (data) => payloadAct(data), "POST");
    app.api("/api/manage", (data) => payloadManage(data), "POST");
    app.api("/api/start", (data) => runBridgeStart(data), "POST");
    await app.run();
    console.log("[dsh-monitor] mode=hosted (SidecarApp 已监听宿主端口)");
    return;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const p = url.pathname;
    const sendJson = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      try {
        const html = fs.readFileSync(HTML_PATH, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("index.html 缺失");
      }
      return;
    }
    if (req.method === "GET" && p === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end("/* standalone: no host bridge */");
      return;
    }
    if (req.method === "GET" && p === "/api/snapshot") {
      sendJson(200, payloadSnapshot({
        job: url.searchParams.get("job") || "",
        since: url.searchParams.get("since") || "0",
        archived: url.searchParams.get("archived") || "0",
        scope: url.searchParams.get("scope") || "active",
      }));
      return;
    }
    if (req.method === "GET" && p === "/api/detail") {
      sendJson(200, payloadDetail({
        job: url.searchParams.get("job") || "",
        scope: url.searchParams.get("scope") || "active",
      }));
      return;
    }
    if (req.method === "GET" && p === "/api/reply") {
      sendJson(200, payloadReply({
        job: url.searchParams.get("job"),
        name: url.searchParams.get("name"),
        scope: url.searchParams.get("scope") || "active",
      }));
      return;
    }
    if (req.method === "GET" && p === "/api/health") {
      sendJson(200, payloadHealth());
      return;
    }
    if (req.method === "POST" && (p === "/api/act" || p === "/api/manage" || p === "/api/start")) {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", async () => {
        let data = {};
        try {
          data = body ? JSON.parse(body) : {};
        } catch {
          sendJson(400, { ok: false, error: "invalid json" });
          return;
        }
        if (p === "/api/act") sendJson(200, await payloadAct(data));
        else if (p === "/api/manage") sendJson(200, payloadManage(data));
        else sendJson(200, await runBridgeStart(data));
      });
      return;
    }
    sendJson(404, { ok: false, error: "not found: " + p });
  });

  const port = Number(process.env.DSH_MONITOR_PORT || "0");
  server.listen(Number.isFinite(port) ? port : 0, "127.0.0.1", () => {
    const addr = server.address();
    const bound = addr && typeof addr === "object" ? addr.port : 0;
    console.log("[dsh-monitor] mode=standalone");
    console.log("[sidecar] listening on 127.0.0.1:" + bound);
  });
}

main().catch((e) => {
  console.error("[dsh-monitor] fatal: " + (e && e.stack ? e.stack : e));
  process.exit(1);
});

process.on("SIGTERM", () => process.exit(0));