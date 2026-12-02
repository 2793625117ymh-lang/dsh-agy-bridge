---
name: dsh-bridge
description: 把开发任务派给 DeepSeek Harness（DSH）在后台执行，并接收它的提问、进度、错误和最终结果。当用户说「让 DSH 去做」「派给 dsh」「让 DeepSeek 那边跑一下」「用梵心/DSH 写这个」「同时让 DSH 干另外几件事」，或需要把耗时的重构、反复跑测试、独立审查丢到后台并继续当前会话时使用。区别于 MCP 工具调用：这是后台 job + 事件门铃，不阻塞本会话，可追问、可打断、可并行。
---

# dsh-bridge：把活派给 DSH

把任务交给 DeepSeek Harness 在后台跑，它在跑的过程中能提问、能报错，你在自己的会话里等门铃响。

**和 MCP 的区别（重要）**：MCP 的阻塞工具调用等结果时主会话什么都干不了；而异步轮询模式又要反复查询。本工具是 `start` 之后立刻返回，用 `wait` 挂门铃，中间可以继续做别的事。

## 路径

```text
BRIDGE = <dsh-agy-bridge>/bridge.mjs
```

把 `<dsh-agy-bridge>` 替换为你本机克隆仓库的绝对路径，所有命令都是 `node ${BRIDGE} <子命令>`。

先跑一次自检确认环境没坏：

```bash
node <dsh-agy-bridge>/bridge.mjs doctor
```

期望输出里有 `DSH 入口 : desktop（…）` 且 `校验 : exe=true cli=true`。如果报「找不到 DSH 执行入口」，停下来报告，别硬跑。

## 1. 派活

`run_command` 执行，**WaitMsBeforeAsync 设 500** 让它转后台：

```bash
node <dsh-agy-bridge>/bridge.mjs start <jobDir> \
  --agent dsh-acp \
  --cwd <执行方工作目录的绝对路径> \
  [--model <模型名>] [--effort <low|medium|high|xhigh|max>] [--auto-approve] \
  --prompt-file <任务书路径> \
  --timeout <秒，默认 1800> \
  --wait-start 20
```

- **--agent**：优先用 `dsh-acp`（ACP 长连接，保留多轮 `sessionId`、实时思考/工具/用量流、可中途 `answer` 放行权限、可 `resume`）；若只要一次性执行可退回 `dsh`（`--mode headless`）。
- **jobDir**：每个任务一个新目录，例如 `<dsh-agy-bridge>/jobs/feat-oauth`。同一目录只能 `start` 一次，续跑用 `resume`。
- **--cwd**：DSH 在哪个目录里干活，必须绝对路径（`resume` 时需与创建时一致）。
- **--prompt-file**：任务书。也可以 `--prompt "一句话"`，但多行任务书用文件更稳（Windows 命令行转义会把引号吃掉）。
- **--auto-approve**：自动放行工具权限请求；不加时遇到敏感工具会抛 `QUESTION` 等你调 `answer <n> allow`（或用户在 DSH 监看面板点放行）。
- **--timeout**：`headless` 模式的单轮执行超时。

`start` 会在 `--wait-start`（默认 20 秒）内等 `READY`/`QUESTION`/`TURN_DONE`/`EXIT`，若仍在跑就退出返回——用 `wait` 继续挂门铃。

## 2. 挂门铃

之后任何时候用 `run_command` 起来等事件。**WaitMsBeforeAsync 设 500 转后台**，命令结束时你会收到高优先级 `SYSTEM_MESSAGE` 唤醒：

```bash
node <dsh-agy-bridge>/bridge.mjs wait <jobDir> --timeout 240
```

- 默认仅在收到 **门铃事件（`QUESTION` / `TURN_DONE` / `ERROR` / `EXIT`）** 时退出返回，期间到达的 `PROGRESS`/`SENT` 会一并打印出来但不会提前打断等待（如需任一事件立刻返回加 `--any`）。
- 省略 `--timeout` 会一直等到有门铃事件。
- 超时只打印一行 `NO_EVENT timeout=240` 并正常退出，未读事件留给下一次 `wait`。
- **每个 job 同一时间只挂一个 `wait`**。处理完事件后如果还有事要等，立刻再挂一个。
- 收到提醒说「命令还在运行」就继续等原来那个，别另开。

## 3. 事件表

| 输出 | 怎么处理 |
|---|---|
| `READY` | 执行方起来了，看 `kind/note` 确认用的是哪个入口 |
| `SENT kind=prompt` | 任务书已投递 |
| `TURN_DONE status=completed` | 本轮做完，下面附最终回复（也存到 `<jobDir>/replies/NNNN.md`）。判断任务是否完成，完成后 `exit` 或派下一步 |
| `TURN_DONE status=failed/interrupted` | 本轮失败或被叫停，看 `ERROR` 和 `logs/stderr.log` |
| `QUESTION n=<编号>` | 执行方卡住了要你拍板，按第 4 节尽快答 |
| `ERROR ...` | 执行出错，按内容处理 |
| `EXIT expected=true` | 正常收尾，job 结束 |
| `EXIT expected=false` | 异常退出，先 `status` 确认，再决定是否重开 |
| `NO_EVENT timeout=<秒>` | 这次限时等待结束，还有事要等就再挂 |

## 4. 回答提问

```bash
node <dsh-agy-bridge>/bridge.mjs answer <jobDir> <n> "<答案>"
```

规矩：

- **能从代码、需求、项目规则里查到的事实，直接答并给出处**，别把问题抛回给用户。
- **涉及业务取舍、范围变更、要不要改设计**——先问用户，拿到答复再回给执行方。
- 独立审查任务只给事实和出处，别透露你自己的判断。

## 5. 其他操作

| 命令 | 用途 |
|---|---|
| `progress <jobDir> [条数]` | 只读看思考流、工具调用与 Token 用量（默认 40 条） |
| `status <jobDir>` | 看状态、存活、会话号、未答问题、最近 5 条事件。**查状态用它，别去读 events.jsonl** |
| `send <jobDir> "<文字>"` | 派下一步、补充要求、追问（ACP 模式直接复用同一 `sessionId`） |
| `resume <jobDir> [--wait-start 20]` | worker 已退出后，用保存的 `agentSessionId` 接回原 ACP 会话 |
| `interrupt <jobDir>` | 打断当前轮（ACP 发 `session/cancel`，headless 杀进程树） |
| `exit <jobDir>` | 关闭 worker（ACP 先发 `session/close`），保留 job 目录供查阅或 `resume` |
| `list <父目录>` | 列出所有 job，看谁还在跑 |

## 6. 任务书必须附上的规矩

每份任务书末尾都要带上这段：

```text
## 与统筹方的沟通
- 缺少信息、需要决定、被卡住时，直接说出来，别猜，也别把问题写进文件。
- 能从需求、代码、项目规则里查到的，先自己查。
- 只在本轮真正做完后停下；如果预计要超过 25 分钟，先说明进度再继续。
```

## 7. 两种标准流程

**开发任务**

1. 写任务书（含第 6 节），`start` 派出去，`--timeout 1800`。
2. 挂 `wait`。每次 `TURN_DONE` 先读回复，验收；有问题就 `send` 修复要求，继续同一个 job。
3. 全部完成 `exit`。

**独立审查**

1. 每轮用新 jobDir。
2. 任务书只给原始需求、项目规则、代码位置和待审版本，**不写你自己的结论**。
3. 挂 `wait`，提问按第 4 节只给事实。
4. `TURN_DONE` 附审查结果，看到 `EXIT` 就收尾。

## 8. 已知边界

- **`dsh-acp` 与 `headless` 差异**：`dsh-acp` 支持多轮上下文、过程进度流（思考/工具/用量）、权限 `answer` 和 `resume`；退回 `--agent dsh`（`headless`）时仍是一次性执行，不支持中途 `answer`。
- **权限回复格式**：ACP 模式遇到 `session/request_permission` 会发 `QUESTION`，`answer <jobDir> <n> allow`（或 `y`/`1`/`同意`）放行，其余拒绝。
- **并发吃额度**：多个 job 同时跑会同时消耗额度，`start` 前确认当前活跃 job 数（`list`）。
- **路径**：DSH 安装支持解包（`resources/app/`）与 `app.asar`，`doctor` 会写清实际入口。
- **别批量删 job 目录**：`events.jsonl` 和 `replies/` 是工作记录。
