/**
 * 测试用执行方。不调用任何模型，按固定剧本产出事件，
 * 用来验证 worker / 事件流 / 门铃游标 / 合规闸的全链路。
 *
 * 剧本由任务书内容决定：
 *   [ASK]      启动后立刻提问一次
 *   [MULTI]    提问两个子问题
 *   [ERROR]    第一轮以 ERROR 结束
 *   [NOEXIT]   本轮结束后不自动退出
 */
export const name = "fake";

export function create({ prompt = "", emit }) {
  let answered = false;
  let done = false;
  const questions = prompt.includes("[MULTI]")
    ? [
        { id: "q1", header: "范围", question: "这次改动要不要动 worktree？" },
        { id: "q2", header: "验收", question: "跑不跑全量测试？" },
      ]
    : [{ id: "q1", header: "确认", question: "这个任务书我理解成重构+补测试，对吗？" }];

  return {
    async start() {
      emit("READY", { agent: "fake", sandbox: "none", note: "测试执行方，不调用模型" });
      if (prompt.includes("[ASK]") || prompt.includes("[MULTI]")) {
        emit("QUESTION", { n: 1, text: "启动后按剧本提问", questions });
      } else {
        queueMicrotask(() => finish("completed"));
      }
      return { sessionId: "fake-1" };
    },

    async answer(n, text) {
      if (answered) return;
      answered = true;
      emit("INFO", { message: `执行方收到问题 #${n} 的答复`, answer: text });
      if (prompt.includes("[ERROR]")) {
        finish("failed", "剧本要求：第一轮报错");
      } else {
        finish("completed");
      }
    },

    async send(text) {
      emit("INFO", { message: "执行方收到新消息", text: String(text).slice(0, 200) });
      return { via: "turn" };
    },

    async interrupt() {
      emit("INFO", { message: "执行方被打断" });
      return true;
    },
  };

  function finish(status, detail) {
    if (done) return;
    done = true;
    if (status === "failed") {
      emit("ERROR", { message: detail ?? "执行失败" });
    } else {
      emit("TURN_DONE", {
        status,
        text: answered ? "按你的答复已完成：重构完成，补了 3 个测试。" : "任务已按任务书完成。",
        details: "fake driver",
      });
    }
    if (!prompt.includes("[NOEXIT]")) {
      emit("EXIT", { reason: "执行方已完成并退出", expected: true });
    }
  }
}
