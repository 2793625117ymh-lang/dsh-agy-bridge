import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { initJob, readState, patchState, jobPaths, atomicWrite, workerAlive } from "../lib/jobs.mjs";
import { appendEvent, takeNewEvents, readAllEvents, pendingQuestions, writeCursor } from "../lib/events.mjs";

const BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bridge.mjs");

function freshJob(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-"));
  initJob(dir, { agent: "fake", cwd: dir, sandbox: "workspace-write", prompt: "hello", ...extra });
  return dir;
}

test("initJob 建立目录与 state，events 清空、游标归零", () => {
  const dir = freshJob();
  const st = readState(dir);
  assert.equal(st.agent, "fake");
  assert.equal(st.status, "starting");
  assert.equal(st.seq, 0);
  const p = jobPaths(dir);
  assert.ok(fs.existsSync(p.events));
  assert.equal(fs.readFileSync(p.cursor, "utf8"), "0");
  assert.equal(fs.readFileSync(p.prompt, "utf8"), "hello");
});

test("原子写能覆盖同名文件（Windows rename 重试路径）", () => {
  const dir = freshJob();
  const f = path.join(dir, "x.tmp");
  atomicWrite(f, "a");
  atomicWrite(f, "b");
  atomicWrite(f, "c");
  assert.equal(fs.readFileSync(f, "utf8"), "c");
});

test("门铃游标：只交新事件，未读留给下一次", () => {
  const dir = freshJob();
  appendEvent(dir, 1, "READY", { agent: "fake", sandbox: "none" });
  appendEvent(dir, 2, "QUESTION", { n: 1, text: "t", questions: [{ id: "q1", question: "?" }] });

  const a = takeNewEvents(dir);
  assert.equal(a.fresh.length, 2);
  assert.equal(a.fresh[0].type, "READY");

  const b = takeNewEvents(dir);
  assert.equal(b.fresh.length, 0, "第二次不应重复交付");

  appendEvent(dir, 3, "TURN_DONE", { status: "completed", text: "done" });
  const c = takeNewEvents(dir);
  assert.equal(c.fresh.length, 1);
  assert.equal(c.fresh[0].type, "TURN_DONE");
});

test("advance=false 是纯观察，不动游标", () => {
  const dir = freshJob();
  appendEvent(dir, 1, "READY", {});
  const a = takeNewEvents(dir, { advance: false });
  assert.equal(a.fresh.length, 1);
  const b = takeNewEvents(dir);
  assert.equal(b.fresh.length, 1, "未推进，仍应交付");
});

test("坏行跳过而不炸：stdout 污染不影响事件流", () => {
  const dir = freshJob();
  const p = jobPaths(dir);
  fs.appendFileSync(p.events, "这不是 JSON\n{broken\n", "utf8");
  appendEvent(dir, 1, "READY", {});
  const all = readAllEvents(dir);
  assert.equal(all.length, 1);
  assert.equal(all[0].type, "READY");
});

test("pendingQuestions：答过的不再算未答", () => {
  const dir = freshJob();
  appendEvent(dir, 1, "QUESTION", { n: 1, questions: [{ id: "q1", question: "?" }] });
  appendEvent(dir, 2, "QUESTION", { n: 2, questions: [{ id: "q1", question: "?" }] });
  assert.equal(pendingQuestions(dir).length, 2);
  appendEvent(dir, 3, "SENT", { kind: "answer", n: 1 });
  const left = pendingQuestions(dir);
  assert.equal(left.length, 1);
  assert.equal(left[0].n, 2);
});

test("workerAlive 对已消失的 pid 返回 false（不依赖 /proc）", () => {
  const dir = freshJob();
  patchState(dir, { workerPid: 999999 });
  assert.equal(workerAlive(dir), false);
  patchState(dir, { workerPid: process.pid });
  assert.equal(workerAlive(dir), true);
});

test("bridge start 后跨命令 worker 仍存活，且能完成 answer -> exit 闭环", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-e2e-"));
  try {
    const startOut = execFileSync(
      process.execPath,
      [BRIDGE, "start", dir, "--agent", "fake", "--cwd", dir, "--prompt", "[ASK][NOEXIT]", "--wait-start", "5"],
      { encoding: "utf8", windowsHide: true }
    );
    assert.match(startOut, /QUESTION n=1/);

    const st0 = readState(dir);
    assert.equal(st0.status, "running");
    assert.equal(workerAlive(dir), true, "start 子进程退出后 worker 应继续存活");

    execFileSync(process.execPath, [BRIDGE, "answer", dir, "1", "确认"], { encoding: "utf8", windowsHide: true });
    const waitOut = execFileSync(process.execPath, [BRIDGE, "wait", dir, "--timeout", "10"], { encoding: "utf8", windowsHide: true });
    assert.match(waitOut, /TURN_DONE status=completed/);

    execFileSync(process.execPath, [BRIDGE, "exit", dir], { encoding: "utf8", windowsHide: true });
    for (let i = 0; i < 20; i++) {
      if (readState(dir)?.status === "closed") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(readState(dir).status, "closed");
    assert.equal(workerAlive(dir), false);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
