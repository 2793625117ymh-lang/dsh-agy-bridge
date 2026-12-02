import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";

/**
 * DSH 执行方驱动。
 *
 * L1（本文件已实现）：--profile headless，一次性执行，stdout 收结果。
 * L2（P3）：--profile acp，ACP v1 over stdio，支持多轮与中途提问。
 *
 * 启动方式取自本机已在跑的 mcp-antigravity/server.js：
 *   DeepSeek Harness.exe --expose-internals <app.asar>/.../dsh-desktop-host/lib/cli.js \
 *     --profile headless [--session-id ID] "<task>"
 *   env: ELECTRON_RUN_AS_NODE=1
 */

const EXE_NAME = "DeepSeek Harness.exe";

function installCandidates(env) {
  return [
    env.DSH_INSTALL_DIR,
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "DeepSeek Harness"),
    env.PROGRAMFILES && path.join(env.PROGRAMFILES, "DeepSeek Harness"),
    env["PROGRAMFILES(X86)"] && path.join(env["PROGRAMFILES(X86)"], "DeepSeek Harness"),
  ].filter(Boolean);
}

/**
 * 解析 asar 内 cli.js 路径。
 * 正常安装是 resources/app.asar（对普通 node 不可见，只能把路径交给 Electron 解析）；
 * 解包运行时是 resources/app（真实文件，可直接校验）。
 */
function resolveCli(installDir) {
  const res = path.join(installDir, "resources");
  const asar = path.join(res, "app.asar");
  const appDir = path.join(res, "app");
  const tail = ["dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"];
  if (isFile(asar)) return { cli: path.join(asar, ...tail), form: "asar" };
  if (fs.existsSync(appDir)) return { cli: path.join(appDir, ...tail), form: "unpacked" };
  return null;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * 按三级回退找 DSH 执行入口。
 * app.asar 内部文件对普通 node 不可见，所以只校验 asar 文件本身存在。
 */
export function discoverDsh(env = process.env) {
  if (env.DSH_EXE && env.DSH_CLI) {
    return { kind: "desktop", exe: env.DSH_EXE, cli: env.DSH_CLI, note: "来自环境变量 DSH_EXE / DSH_CLI" };
  }

  const tried = [];
  for (const dir of installCandidates(env)) {
    const exe = path.join(dir, EXE_NAME);
    tried.push(exe);
    if (!isFile(exe)) continue;
    const r = resolveCli(dir);
    if (!r) { tried.push(path.join(dir, "resources", "app[.asar]")); continue; }
    return {
      kind: "desktop",
      exe,
      cli: r.cli,
      installDir: dir,
      note: "桌面端 " + r.form + " 形式的 dsh-desktop-host/cli.js",
    };
  }

  const npmCli = findNpmDsh(env);
  if (npmCli) {
    return { kind: "npm", exe: process.execPath, cli: npmCli, note: "npm 全局 @deepseek-ai/dsh" };
  }

  throw new Error(
    "找不到 DSH 执行入口。试过：" +
      [...installCandidates(env), "npm 全局 @deepseek-ai/dsh"].join("；") +
      "。可用 DSH_EXE / DSH_CLI 环境变量显式指定。"
  );
}

function findNpmDsh(env) {
  const roots = [];
  if (env.APPDATA) roots.push(path.join(env.APPDATA, "npm", "node_modules"));
  if (env.ProgramFiles) roots.push(path.join(env.ProgramFiles, "nodejs", "node_modules"));
  for (const r of roots) {
    const p = path.join(r, "@deepseek-ai", "dsh", "lib", "bin.js");
    if (isFile(p)) return p;
  }
  return null;
}

/** 杀整棵进程树，Windows 原生，不依赖 /proc。 */
export function killTree(pid) {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    execFile("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true }, () => resolve());
  });
}

export function create({ jobDir, emit, state }) {
  const timeoutMs = Number(state?.timeoutMs ?? 1800) * 1000;
  const cwd = state?.cwd ?? process.cwd();
  const stderrLog = jobDir ? path.join(jobDir, "logs", "stderr.log") : null;
  let target = null;
  let child = null;
  let busy = false;
  let closed = false;

  return {
    async start() {
      target = discoverDsh(process.env);
      emit("READY", {
        agent: "dsh",
        mode: "headless",
        kind: target.kind,
        exe: target.exe,
        cli: target.cli,
        note: target.note,
      });
      return { sessionId: null };
    },

    /** L1 一次性执行。立刻返回，不阻塞 worker 的指令轮询。 */
    async send(text) {
      if (busy) throw new Error("执行方正忙，等这一轮结束再发");
      if (closed) throw new Error("driver 已关闭");
      if (!target) throw new Error("driver 未 start");
      busy = true;
      void runOnce(String(text))
        .catch((e) => emit("ERROR", { message: e.message }))
        .finally(() => { busy = false; });
      return { via: "headless" };
    },

    async answer() {
      emit("INFO", { message: "headless 模式不支持中途回答：本轮是一次性执行" });
    },

    async interrupt() {
      if (!child?.pid) return false;
      await killTree(child.pid);
      emit("INFO", { message: "已终止执行端子进程树", pid: child.pid });
      return true;
    },

    async close() {
      closed = true;
      if (child?.pid) await killTree(child.pid);
    },
  };

  function runOnce(task) {
    const args =
      target.kind === "desktop"
        ? ["--expose-internals", target.cli, "--profile", "headless", task]
        : [target.cli, "--profile", "headless", task];

    const env = { ...process.env };
    if (target.kind === "desktop") env.ELECTRON_RUN_AS_NODE = "1";

    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      let stdout = "";
      let stderr = "";
      let settled = false;

      child = spawn(target.exe, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };

      const timer = setTimeout(async () => {
        await killTree(child?.pid);
        finish(reject, new Error("执行超时（" + Math.round(timeoutMs / 1000) + " 秒）"));
      }, timeoutMs);

      child.stdout?.on("data", (d) => { stdout += d.toString("utf-8"); });
      child.stderr?.on("data", (d) => { stderr += d.toString("utf-8"); });
      child.on("error", (e) => finish(reject, e));
      child.on("close", (code) => {
        const secs = Math.round((Date.now() - startedAt) / 100) / 10;
        const errText = stderr.trim();
        if (errText && stderrLog) {
          try {
            fs.mkdirSync(path.dirname(stderrLog), { recursive: true });
            fs.appendFileSync(stderrLog, errText + "\n", "utf8");
          } catch {}
        }
        if (code === 0) {
          emit("TURN_DONE", {
            status: "completed",
            text: stdout.trim() || "（执行完成，但没有文本输出）",
            details: "profile=headless duration=" + secs + "s" + (errText ? " stderr 见 logs/stderr.log" : ""),
          });
        } else {
          const detail = (stderr || stdout).trim().slice(0, 2000);
          emit("ERROR", { message: "DSH 退出码 " + code + "：" + (detail || "(无输出)") });
        }
        finish(resolve, null);
      });
    });
  }
}