import fs from "node:fs";
import { jobPaths, atomicWrite, ensureDir } from "./jobs.mjs";

/** 统筹方需要处理的事件类型。语义对齐 agent-bridge 的四类门铃。 */
export const EVENT_TYPES = ["READY", "INFO", "SENT", "QUESTION", "TURN_DONE", "ERROR", "EXIT", "PROGRESS"];

/** 追加一条事件。seq 由调用方持有，保证单调。 */
export function appendEvent(jobDir, seq, type, data = {}) {
  if (!EVENT_TYPES.includes(type)) throw new Error(`未知事件类型：${type}`);
  const p = jobPaths(jobDir);
  ensureDir(p.root);
  fs.appendFileSync(p.events, JSON.stringify({ seq, t: Date.now(), type, ...data }) + "\n", {
    encoding: "utf8",
  });
  return seq;
}

/** 读全部事件。坏行直接跳过——stdout 纯净性不由本工具保证。 */
export function readAllEvents(jobDir) {
  let raw = "";
  try {
    raw = fs.readFileSync(jobPaths(jobDir).events, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o.type === "string") out.push(o);
    } catch {
      /* 忽略坏行 */
    }
  }
  return out;
}

export function readCursor(jobDir) {
  try {
    return Math.max(0, Number(fs.readFileSync(jobPaths(jobDir).cursor, "utf8")) || 0);
  } catch {
    return 0;
  }
}

export function writeCursor(jobDir, n) {
  atomicWrite(jobPaths(jobDir).cursor, String(n));
}

/**
 * 取游标之后的新事件，并把游标推到已交出去的位置。
 * 未读事件留给下一次 wait；advance=false 用于纯观察。
 */
export function takeNewEvents(jobDir, { advance = true } = {}) {
  const all = readAllEvents(jobDir);
  const from = readCursor(jobDir);
  const fresh = all.slice(from);
  if (advance && fresh.length) writeCursor(jobDir, from + fresh.length);
  return { fresh, from, total: all.length };
}

/** 尚未回答的问题。 */
export function pendingQuestions(jobDir) {
  const all = readAllEvents(jobDir);
  const answered = new Set(
    all.filter((e) => e.type === "SENT" && e.kind === "answer").map((e) => e.n)
  );
  return all.filter((e) => e.type === "QUESTION" && !answered.has(e.n));
}
