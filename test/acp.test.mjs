import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readState } from "../lib/jobs.mjs";
import { readAllEvents } from "../lib/events.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.resolve(HERE, "..", "bridge.mjs");
const MOCK = path.join(HERE, "mock-acp.mjs");

function freshDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function envFor(dir) {
  return Object.assign({}, process.env, {
    DSH_EXE: process.execPath,
    DSH_CLI: MOCK,
    MOCK_ACP_LOG: path.join(dir, "mock.log"),
    MOCK_ACP_STATE: path.join(dir, "mock-state.json"),
  });
}

function run(args, dir) {
  return execFileSync(process.execPath, [BRIDGE].concat(args), {
    encoding: "utf8",
    windowsHide: true,
    timeout: 90000,
    env: envFor(dir),
  });
}

function readLog(dir) {
  const f = path.join(dir, "mock.log");
  let raw = "";
  try {
    raw = fs.readFileSync(f, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 半行忽略 */
    }
  }
  return out;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitClosed(dir, budgetMs) {
  const budget = budgetMs || 15000;
  const t0 = Date.now();
  while (Date.now() - t0 < budget) {
    const st = readState(dir);
    if (st && st.status === "closed") return true;
    sleepSync(100);
  }
  return false;
}

function events(dir) {
  return readAllEvents(dir);
}

/** 起一个 job，跑到第一个 QUESTION，返回目录。 */
function startToQuestion(dir, extraArgs) {
  const args = ["start", dir, "--agent", "dsh-acp", "--cwd", dir, "--prompt", "第一轮任务", "--wait-start", "40"];
  for (const a of extraArgs || []) args.push(a);
  return run(args, dir);
}

function teardown(dir) {
  try {
    run(["exit", dir], dir);
  } catch {
    /* worker 可能已经退出 */
  }
  waitClosed(dir, 15000);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 上偶尔文件被占用，留给系统清 */
  }
}

test("ACP 冷启动：initialize + session/new 后 READY 带 sessionId", () => {
  const dir = freshDir("acp-cold-");
  try {
    const out = startToQuestion(dir);
    assert.match(out, /READY/, "应打印 READY");
    assert.match(out, /mode=acp/, "READY 应带 mode=acp");
    const st = readState(dir);
    assert.equal(st.agent, "dsh-acp");
    assert.match(String(st.agentSessionId), /^mock-sess-/, "sessionId 应由服务端生成");

    const logs = readLog(dir);
    const init = logs.find((l) => l.method === "initialize");
    assert.ok(init, "应发过 initialize");
    assert.equal(init.params.protocolVersion, 1);
    assert.equal(init.params.clientInfo.name, "dsh-agy-bridge");
    assert.ok(logs.some((l) => l.method === "session/new"), "应发过 session/new");
    const prompt = logs.find((l) => l.method === "session/prompt");
    assert.ok(prompt, "首轮 prompt 应自动投递");
    assert.equal(prompt.params.prompt[0].type, "text");
    assert.equal(prompt.params.prompt[0].text, "第一轮任务");
  } finally {
    teardown(dir);
  }
});

test("--model 与 --effort 解析成 ACP 认的 value 并发 set_config_option", () => {
  const dir = freshDir("acp-model-");
  try {
    startToQuestion(dir, ["--model", "DeepSeek-V4-Pro", "--effort", "max"]);
    const logs = readLog(dir);
    const setModel = logs.find((l) => l.method === "session/set_config_option" && l.params.configId === "model");
    assert.ok(setModel, "应设置 model");
    assert.equal(setModel.params.value, '["deepseek-official","deepseek-v4-pro"]', "模型名要转成 JSON 数组 value");
    const setEffort = logs.find((l) => l.method === "session/set_config_option" && l.params.configId === "reasoning_effort");
    assert.ok(setEffort, "应设置 reasoning_effort");
    assert.equal(setEffort.params.value, "max");
  } finally {
    teardown(dir);
  }
});

test("session/update 投影成 PROGRESS：thought / tool_start / tool_end / usage / message", () => {
  const dir = freshDir("acp-progress-");
  try {
    startToQuestion(dir);
    const prog = events(dir).filter((e) => e.type === "PROGRESS");
    const kinds = new Set(prog.map((e) => e.kind));
    assert.ok(kinds.has("thought"), "应有思考流");
    assert.ok(kinds.has("tool_start"), "应有工具开始");
    assert.ok(kinds.has("tool_end"), "应有工具结束");
    assert.ok(kinds.has("usage"), "应有用量");
    assert.ok(kinds.has("message"), "应有消息流");

    const usage = prog.find((e) => e.kind === "usage");
    assert.equal(usage.used, 1234);
    assert.equal(usage.size, 128000);
    const start = prog.find((e) => e.kind === "tool_start");
    assert.equal(start.title, "read_file");
    assert.equal(start.toolCallId, "tc-1");
    const end = prog.find((e) => e.kind === "tool_end");
    assert.equal(end.status, "completed");
  } finally {
    teardown(dir);
  }
});

test("request_permission 转成 QUESTION，answer allow 后本轮完成", () => {
  const dir = freshDir("acp-perm-");
  try {
    startToQuestion(dir);
    const q = events(dir).find((e) => e.type === "QUESTION");
    assert.ok(q, "权限请求应转成 QUESTION");
    assert.equal(q.n, 1);
    assert.equal(q.questions[0].id, "permission");

    run(["answer", dir, "1", "allow"], dir);
    const out = run(["wait", dir, "--timeout", "30"], dir);
    assert.match(out, /TURN_DONE status=completed/);

    const logs = readLog(dir);
    const choice = logs.find((l) => l.method === "permission-choice");
    assert.ok(choice, "替身应收到放行决定");
    assert.equal(choice.optionId, "allow-once");

    const done = events(dir).find((e) => e.type === "TURN_DONE");
    assert.match(String(done.text), /这是本轮回复正文/, "回复正文应由 agent_message_chunk 累积");
  } finally {
    teardown(dir);
  }
});

test("第二轮 send 复用同一 sessionId，不重新 session/new", () => {
  const dir = freshDir("acp-multiturn-");
  try {
    startToQuestion(dir);
    run(["answer", dir, "1", "allow"], dir);
    run(["wait", dir, "--timeout", "30"], dir);

    run(["send", dir, "第二轮任务"], dir);
    run(["wait", dir, "--timeout", "30"], dir);
    const q2 = events(dir).filter((e) => e.type === "QUESTION");
    assert.equal(q2.length, 2, "第二轮应再要一次权限");
    run(["answer", dir, "2", "allow"], dir);
    run(["wait", dir, "--timeout", "30"], dir);

    const logs = readLog(dir);
    const newCount = logs.filter((l) => l.method === "session/new").length;
    assert.equal(newCount, 1, "只应建一次会话");
    const prompts = logs.filter((l) => l.method === "session/prompt");
    assert.equal(prompts.length, 2, "应有两次 prompt");
    assert.equal(prompts[1].params.sessionId, prompts[0].params.sessionId, "两轮必须同会话");
  } finally {
    teardown(dir);
  }
});

test("上一轮仍在执行时 send 被拒：ERROR + SENT via=rejected", () => {
  const dir = freshDir("acp-busy-");
  try {
    startToQuestion(dir);
    run(["send", dir, "插队消息"], dir);
    sleepSync(600);

    const all = events(dir);
    assert.ok(
      all.some((e) => e.type === "ERROR" && /上一轮仍在执行/.test(String(e.message))),
      "应明确报错说上一轮未结束",
    );
    assert.ok(
      all.some((e) => e.type === "SENT" && e.via === "rejected"),
      "SENT 应标记 via=rejected",
    );
    const logs = readLog(dir);
    assert.equal(
      logs.filter((l) => l.method === "session/prompt").length,
      1,
      "插队的那条不应真的发出去",
    );
  } finally {
    teardown(dir);
  }
});

test("interrupt 发 session/cancel，本轮以 interrupted 收尾", () => {
  const dir = freshDir("acp-interrupt-");
  try {
    startToQuestion(dir);
    run(["interrupt", dir], dir);
    const out = run(["wait", dir, "--timeout", "30"], dir);
    assert.match(out, /TURN_DONE status=interrupted/);
    const logs = readLog(dir);
    assert.ok(logs.some((l) => l.method === "session/cancel"), "应发 session/cancel");
  } finally {
    teardown(dir);
  }
});

test("exit 触发 session/close；resume 用原 sessionId 接回", () => {
  const dir = freshDir("acp-resume-");
  try {
    startToQuestion(dir);
    run(["answer", dir, "1", "allow"], dir);
    run(["wait", dir, "--timeout", "30"], dir);
    const sid = readState(dir).agentSessionId;
    assert.ok(sid, "应保存 sessionId");

    run(["exit", dir], dir);
    assert.equal(waitClosed(dir, 15000), true, "exit 后应进入 closed");
    assert.ok(readLog(dir).some((l) => l.method === "session/close"), "exit 应触发 session/close");

    const out = run(["resume", dir, "--wait-start", "40"], dir);
    assert.match(out, /接回会话/, "resume 应打印接回的会话号");
    assert.equal(fs.existsSync(path.join(dir, "prompt.md")), true, "resume 应保留原 prompt.md 记录");

    const logs = readLog(dir);
    const rs = logs.filter((l) => l.method === "session/resume");
    assert.equal(rs.length, 1, "应发恰一次 session/resume");
    assert.equal(rs[0].params.sessionId, sid, "resume 必须用原 sessionId");
    assert.equal(rs[0].params.cwd, path.resolve(dir), "resume 必须回放原 cwd");
    assert.equal(readState(dir).agentSessionId, sid, "接回后 sessionId 应保持不变");
    assert.equal(
      logs.filter((l) => l.method === "session/new").length,
      1,
      "resume 不应再建新会话",
    );
    assert.equal(logs.filter((l) => l.method === "session/prompt").length, 1, "resume 不应重投首轮 prompt");

    run(["send", dir, "恢复后继续"], dir);
    const qOut = run(["wait", dir, "--timeout", "30"], dir);
    assert.match(qOut, /QUESTION n=2/, "resume 后的新问题编号应单调递增为 #2");
    run(["answer", dir, "2", "allow"], dir);
    const dOut = run(["wait", dir, "--timeout", "30"], dir);
    assert.match(dOut, /TURN_DONE status=completed/);
  } finally {
    teardown(dir);
  }
});