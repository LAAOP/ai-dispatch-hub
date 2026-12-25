# AI Dispatch Hub · 解耦全自动多 AI 派活与额度指挥台

一个**独立运行、完全解耦**的本地多 AI 调度中枢与实时可视化控制台。无论是 **Antigravity**、**Codex CLI**、**Claude Code**、命令行脚本，还是你自己在浏览器里，都可以共享同一套 AI 工具池、实时额度状态、任务队列与防覆盖锁。

---

## 核心能力

1. **老板实时监工大屏 & 拟人化 AI 办公室（Web Dashboard）**：
   - 默认运行于 `http://127.0.0.1:47890`，采用 **左主（派活流水线 + 战果/终端/指令三段观战台）+ 右侧独立滚动条目化 AI 办公室** 双栏布局，SSE 毫秒级实时推送。
   - 每个 AI 工位配有专属**拟人化动态 SVG 小人**（干活狂敲键盘、空闲喝咖啡冒热气、纯免费锁定打盹、断连举红旗求救、已下班空工位），悬停即可弹出完整详情浮层，支持下拉热切换模型、查看今日/历史总成功率与 Tokens 消耗，以及长连接 **`🔌 一键重连`**。
2. **四档费用与路由模式（一键切换）**：
   - **`free_only`（纯免费模式）**：只派发给永久免费（含零积分模型）或官方赠送余额 > 0 的工具，**硬锁死所有消耗充值现金的 API**。
   - **`free_first`（免费优先模式）**：优先消耗免费/赠送工具；当免费池忙碌、401 掉线或额度耗尽时，自动故障转移到 DeepSeek 等付费 API 兜底。
   - **`all_available`（全开并发模式）**：免费工具 + 收费 API 全部解锁，代码工程优先派 Agent 工具，纯文本/分析/翻译/写文档自动分流给高速 API 并发执行。
   - **`pinned`（指定模式）**：仅响应显式指定目标 Worker 的任务。
3. **内置高可靠适配器 + 随时扩展新工具**：
   - **WorkBuddy（常驻 ACP 长连接）**：单进程常驻 `codebuddy --acp`（规避 `-p` 短进程 25 分钟 401 掉线与多进程互踢），自动拉取零积分模型清单、自动审批权限、支持同会话自动返修、桌面端冲突提醒与一键重连。
   - **OpenCode（官方免费写代码池）**：复用本机 OpenCode CLI 与已登录账号，仅启用官方永久免费模型（`--standalone --auto --archived --format json` 隔离不污染桌面端），支持同会话追单与动态配额自动冷却。
   - **腾讯 TokenHub / 通用 OpenAI-Compatible API（SSE 流式保活）**：支持官方免费赠送池（零付费计费）与自动对话模型过滤，采用真 SSE 流式输出 + 瞬时断连重试，避免生成超长代码时 `fetch failed`；可在界面点击 **`+ 新增 AI 工具`** 随时热接入任意兼容 API。
   - **DSH（DeepSeek Harness 无头引擎）**：`dsh.cmd --profile headless -`（stdin 传参规避 Windows 转义坑），API Key 长期有效支持并发，自动调官方 `/user/balance` 精确拆分赠送额度与充值余额。
   - **Codex CLI 扩展槽**：示范如何接入其他本地 Agent CLI（默认关闭，可在面板一键启用）。
4. **工程级防踩坑护栏**：
   - **工作区防覆盖写锁**：同一目录 `cwd` 同时最多只允许一个写代码类 AI 修改文件，避免互相覆盖；纯文本 API 不受锁限制可自由并发。
   - **自动验收 + 同会话返修闭环**：支持传 `verifyCmd` 与 `maxRepairs`，验收失败自动回传报错在原会话中修复。
   - **每日付费预算熔断**：超出日预算上限自动禁止继续扣费。

---

## 快速开始

### 1. 启动独立调度中枢与 Web 控制台
```cmd
bin\dispatch-hub.cmd
```
启动后在浏览器打开 **`http://127.0.0.1:47890`** 即可看到实时状态与派活控制台。

> 注：`bin\*.cmd` 已内置 `resolve-node.cmd`，会自动优先定位本机 Node 24/22 运行时，规避旧版系统 Node 与 PowerShell 脚本签名限制。

### 2. CLI 常用命令
```cmd
:: 查看全局状态与余额
bin\dispatch-cli.cmd status

:: 切换为纯免费模式（严锁充值 API）
bin\dispatch-cli.cmd mode free_only

:: 派发一个写代码任务并附带自动验收
bin\dispatch-cli.cmd run "为 utils 补齐单元测试" --cwd "C:\path\to\repo" --verify "npm test" --wait

:: 派发一个纯文本总结任务并自动落盘为 Markdown
bin\dispatch-cli.cmd run "总结这份会议纪要并输出 5 条行动项" --type doc --out "summary.md" --wait

:: 查看 Antigravity 与 Codex 的标准 MCP 接入配置
bin\dispatch-cli.cmd setup-mcp
```

---

## 解耦接入：让 Antigravity 和 Codex 共用同一套派活中枢

`bin\dispatch-mcp.cmd` 实现了标准 MCP（JSON-RPC 2.0 over stdio）协议，并在调用时**自动检测并拉起后台 Hub Daemon**。

### 接入 Codex CLI（`~/.codex/config.toml`）
```toml
[mcp_servers.ai_dispatch_hub]
command = "cmd.exe"
args = ["/c", "C:\\zsh\\Workwork\\08-AgentWork\\ai-dispatch-hub\\bin\\dispatch-mcp.cmd"]

[mcp_servers.ai_dispatch_hub.env]
DISPATCH_MCP_CALLER = "codex"
```

### 接入 Antigravity / Claude Code / Cursor（MCP JSON 配置）
```json
{
  "mcpServers": {
    "ai-dispatch-hub": {
      "command": "cmd.exe",
      "args": ["/c", "C:\\zsh\\Workwork\\08-AgentWork\\ai-dispatch-hub\\bin\\dispatch-mcp.cmd"],
      "env": {
        "DISPATCH_MCP_CALLER": "antigravity"
      }
    }
  }
}
```

接入后，Antigravity 与 Codex 均获得 **10 个原生 MCP 工具**（详见 [AGENT_DISPATCH_SOP.md](./AGENT_DISPATCH_SOP.md)）：
- `dispatch_status` — 派活前必查：实时查看老板当前费用模式、所有 AI 登录态、工位占用、模型与余额
- `dispatch_task` — 派发单个任务（带 `cwd`、`allowedPrefixes` 越界白名单、`verifyCmd` 自动验收、`outputFile` 落盘）
- `dispatch_batch` — 一键批量并发派活，自动按模式、并发槽与目录锁并行调度
- `dispatch_batch_status` — 查询整批进度与每条子任务的结构化交付回执
- `dispatch_followup` — 同会话追单返修（复用原 Worker 与 `sessionId` 上下文，10 秒精准修改）
- `dispatch_job` — 查看单任务结构化交付回执（`changedFiles` 增删行数、`outOfScopeFiles`、`verify` 结果与尾部日志）
- `dispatch_cancel` — 中止运行中或排队中的任务
- `dispatch_set_mode` — 仅在用户明确要求时切换费用模式或预算
- `dispatch_probe` — 立即刷新登录态与余额
- `dispatch_dashboard_url` — 获取老板实时监工大屏地址

---

## 目录结构

```text
ai-dispatch-hub/
├── bin/                   # 跨宿主 .cmd 入口（自动路由 Node 24/22）
├── config/                # 默认 Worker 配置模板（不含任何密钥）
├── public/                # 实时可视化监控与派活 Web 控制台
├── src/
│   ├── adapters/          # 插件化 AI 工具适配器（WorkBuddy ACP / DSH / OpenAI API / Codex）
│   ├── cli/               # 独立 CLI 客户端
│   ├── core/              # 调度中枢 (DispatchHub) 与模式路由引擎 (policy.js)
│   ├── mcp/               # 标准解耦 MCP Server 与 Hub 自动拉起客户端
│   ├── server/            # 本地 HTTP REST + SSE 实时推送服务
│   ├── storage/           # 原子化状态与任务账本持久化
│   └── utils/             # 运行时定位、目录写锁、自动验收与脱敏工具
└── test/                  # 自动化单元测试与协议联调测试
```

## 安全与隐私说明
- 所有本地运行态数据、自定义工具配置与日志均保存在 `data/`，已纳入 `.gitignore`，绝不会提交至 GitHub。
- API Key 优先通过系统环境变量（如 `DEEPSEEK_API_KEY`）读取，且所有日志与前端输出均经过 `redactSecrets` 脱敏过滤。
