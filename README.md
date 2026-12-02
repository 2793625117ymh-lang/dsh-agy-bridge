# dsh-agy-bridge

[![Tests](https://github.com/2793625117ymh-lang/dsh-agy-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/2793625117ymh-lang/dsh-agy-bridge/actions/workflows/test.yml)
![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success)
![License](https://img.shields.io/badge/license-MIT-blue)

让 **Antigravity 派活给 DeepSeek Harness（DSH）** 的异步门铃式桥接与实时监看套件。灵感来自 [agent-bridge](https://github.com/john-lo7798/agent-bridge)，针对 Windows 原生环境与 DSH 桌面端进行了适配，并配套提供 Antigravity 侧边栏监看面板 **`dsh-monitor`**。

- **零第三方依赖**：纯 Node.js（>= 20，ESM），手写 ACP v1 JSON-RPC 客户端与文件事件总线。
- **门铃唤醒不阻塞**：`start` 立刻返回，统筹方用 `wait` 挂后台门铃；收到提问、完成或错误即刻唤醒。
- **Windows 原生**：不依赖 `/proc`；通过 WMI `Win32_Process.Create` 脱离命令执行的 Job Object（避免子进程随命令退出被回收），杀树走 `taskkill /T`。
- **实时监看面板**：配套 `dsh-monitor` sidecar，直接看思考流、工具调用卡片、Token 上下文进度条，还能归档清理历史任务、新建或接回会话。

## 让 AI 帮你一键安装（推荐）

把下面这段直接发给 Antigravity：

```text
请帮我安装 dsh-agy-bridge：
1. 将 https://github.com/2793625117ymh-lang/dsh-agy-bridge.git 克隆到一个本地目录（比如 ~/dsh-agy-bridge）；
2. 运行 `node <目录>/bridge.mjs doctor` 检查 DSH 入口校验是否通过；
3. 将 `<目录>/skill/dsh-bridge/` 复制到 `~/.gemini/config/skills/dsh-bridge/`，并把里面的 `<dsh-agy-bridge>` 替换成实际路径；
4. 将 `<目录>/sidecar/dsh-monitor/` 复制到 `~/.gemini/config/sidecars/dsh-monitor/`，把 `sidecar.json` 里的 `DSH_BRIDGE_ROOT` 改成实际路径，并在 `~/.gemini/config/config.json` 的 `sidecars` 中启用 `"dsh-monitor": { "enabled": true }`；
5. 完成后告诉我重启 Antigravity 即可打开「DSH 监看」面板。
```

## 目录结构

```text
dsh-agy-bridge/
├── bridge.mjs                 # 统筹方 CLI（start / wait / resume / send / answer / progress / status / exit）
├── worker.mjs                 # 后台常驻传话员（独占写入 events.jsonl 与 replies/）
├── lib/
│   ├── jobs.mjs               # job 目录布局、原子写、存活探测
│   ├── events.mjs             # 事件流与 .cursor 门铃游标
│   └── drivers/
│       ├── dsh-acp.mjs        # L2：DSH --profile acp 长连接驱动（多轮会话、实时进度、权限审批、resume）
│       ├── dsh.mjs            # L1：DSH --profile headless 一次性驱动
│       └── fake.mjs           # 测试用离线执行方
├── sidecar/
│   └── dsh-monitor/           # Antigravity sidecar 实时监看面板（支持归档/清理/新建/接回会话）
├── skill/
│   └── dsh-bridge/SKILL.md    # 供 Antigravity 阅读的操作规范
└── test/                      # 16 条自动化单元测试（mock stdio，不消耗真实额度）
```

## 手动使用与命令速查

### 1. 环境自检

```bash
node bridge.mjs doctor
```

确认输出 `DSH 入口 : desktop（...）` 且 `校验 : exe=true cli=true`。也可通过环境变量 `DSH_EXE`、`DSH_CLI` 或 `DSH_INSTALL_DIR` 显式指定 DSH 路径。

### 2. 派活与门铃（L2 ACP 长连接）

```bash
# 1. 启动任务（保持 ACP 会话常驻）
node bridge.mjs start ./jobs/my-task --agent dsh-acp \
  --cwd /abs/path/to/repo \
  --prompt-file ./task.md \
  [--model DeepSeek-V4-Pro] [--effort high] [--auto-approve]

# 2. 挂门铃（默认只在 QUESTION / TURN_DONE / ERROR / EXIT 返回，期间流式打印 PROGRESS）
node bridge.mjs wait ./jobs/my-task --timeout 240

# 3. 追问 / 放行权限 / 查看进度 / 收尾 / 接回会话
node bridge.mjs send     ./jobs/my-task "顺便补个单测"
node bridge.mjs answer   ./jobs/my-task 1 allow
node bridge.mjs progress ./jobs/my-task 40
node bridge.mjs exit     ./jobs/my-task
node bridge.mjs resume   ./jobs/my-task
```

## 面板能力（`dsh-monitor`）

- **真实阶段感知**：实时区分 `执行中`、`待命`、`等审批`、`僵尸`、`失败`、`已结束`；
- **流式时间线聚合**：合并连续思考/输出碎片，将 `tool_start` / `tool_end` 配对成可折叠卡片，顶部进度条实时展示上下文 Token 占用；
- **防堆叠管理**：支持搜索筛选、`归档` / `还原`、`删除`（二次点击防误触）、批量归档/清空已结束任务、一键修复僵尸状态；
- **直接交互**：可在面板右上角 **`+ 新建`** 派发任务、一键 **`放行`/`拒绝`** 权限请求、底部输入框直接追问 **`send`**，以及对已结束的 ACP 任务一键 **`接回会话`**。

也可脱离宿主直接启动调试：`DSH_BRIDGE_ROOT=/abs/path/to/dsh-agy-bridge node sidecar/dsh-monitor/server.mjs`。

## 测试

```bash
node --test test/*.test.mjs
```

所有测试均使用离线 mock（`fake` 驱动与 `test/mock-acp.mjs`），不调用真实模型。

## License

[MIT](LICENSE)
