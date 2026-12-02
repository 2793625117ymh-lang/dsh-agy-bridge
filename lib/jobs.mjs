import fs from "node:fs";
import path from "node:path";

/** job 目录内的固定文件名。全部相对 jobDir。 */
export const LAYOUT = {
  state: "state.json",
  events: "events.jsonl",
  cursor: ".cursor",
  inbox: "inbox",
  replies: "replies",
  logs: "logs",
  prompt: "prompt.md",
};

/** 把 jobDir 展开成一组绝对路径。 */
export function jobPaths(jobDir) {
  const root = path.resolve(jobDir);
  return {
    root,
    state: path.join(root, LAYOUT.state),
    events: path.join(root, LAYOUT.events),
    cursor: path.join(root, LAYOUT.cursor),
    inbox: path.join(root, LAYOUT.inbox),
    replies: path.join(root, LAYOUT.replies),
    logs: path.join(root, LAYOUT.logs),
    prompt: path.join(root, LAYOUT.prompt),
    stderr: path.join(root, LAYOUT.logs, "stderr.log"),
  };
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * 原子写：先写同目录临时文件再 rename。
 * Windows 上 rename 可能因目标被短暂占用报 EPERM，做有限重试。
 */
export function atomicWrite(file, text, { retries = 20 } = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: "utf8" });
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= retries) {
        try { fs.unlinkSync(tmp); } catch {}
        throw e;
      }
      const until = Date.now() + 20;
      while (Date.now() < until) { /* 短自旋，不依赖 sleep */ }
    }
  }
}

/** 建一个 job 目录并写入初始 state。已存在且仍在运行时拒绝重开。 */
export function initJob(jobDir, { agent, cwd, sandbox, name, prompt, forceManual = false }) {
  const p = jobPaths(jobDir);
  ensureDir(p.root);
  ensureDir(p.inbox);
  ensureDir(p.replies);
  ensureDir(p.logs);

  const prev = readState(p.root);
  if (prev && prev.status === "running" && workerAlive(p.root)) {
    throw new Error(`job 已在运行：${p.root}（先 exit 或换目录）`);
  }

  const state = {
    jobId: path.basename(p.root),
    agent,
    cwd: path.resolve(cwd),
    sandbox,
    name: name ?? null,
    forceManual: !!forceManual,
    status: "starting",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    workerPid: null,
    agentSessionId: null,
    seq: 0,
  };
  atomicWrite(p.state, JSON.stringify(state, null, 2));
  atomicWrite(p.prompt, prompt ?? "");
  atomicWrite(p.events, "");
  atomicWrite(p.cursor, "0");
  return state;
}

export function readState(jobDir) {
  try {
    return JSON.parse(fs.readFileSync(jobPaths(jobDir).state, "utf8"));
  } catch {
    return null;
  }
}

/** 合并式更新 state（读-改-写）。worker 与 CLI 共用。 */
export function patchState(jobDir, patch) {
  const cur = readState(jobDir) ?? {};
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  atomicWrite(jobPaths(jobDir).state, JSON.stringify(next, null, 2));
  return next;
}

/** 探测 worker 是否还活着。不依赖 /proc：state 里的 pid + kill(pid,0)。 */
export function workerAlive(jobDir) {
  const st = readState(jobDir);
  if (!st?.workerPid) return false;
  try {
    process.kill(st.workerPid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 列出父目录下所有 job。 */
export function listJobs(parentDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(parentDir, e.name);
    const st = readState(dir);
    if (!st) continue;
    out.push({ dir, ...st, alive: workerAlive(dir) });
  }
  return out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}
