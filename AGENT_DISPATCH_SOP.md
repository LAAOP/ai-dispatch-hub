# AI Dispatch Hub · 主 AI 派活标准操作规程（SOP）

本文档适用于 **Antigravity、Codex CLI、Claude Code** 等所有作为“包工头 / 主控 AI”调用 `ai-dispatch-hub` MCP Server 的智能体。

用户（老板）通过本地监控大屏（`http://127.0.0.1:47890`）掌握模式开关、预算与全局状态，不会亲自手动填表派活；**派活、拆单、验收与返修闭环由主 AI 全权负责**。

---

## 一、派活铁律（必须严格遵守）

1. **派活前必先查状态**：每次准备外包任务前，先调用 `dispatch_status`，确认：
   - 老板当前设置的全局模式：`free_only`（纯免费）/ `free_first`（免费优先）/ `all_available`（全开并发）/ `pinned`（指定）；
   - 每个 AI 工具的登录态（是否 `authenticated` 或 `need_login`）、空闲并发槽与余额。
2. **严禁擅自替老板切付费模式**：
   - 若当前为 `free_only` 且所有免费/赠送工具均不可用（如 WorkBuddy 401 掉线），**严禁擅自调用 `dispatch_set_mode` 切换付费模式**！必须停下并明确向老板汇报原因（引导在监工大屏点击一键重登或切模式）。
3. **写代码任务必配三件套**：
   - `cwd`：准确的目标仓库绝对路径；
   - `allowedPrefixes`：允许外包 AI 改动的文件路径白名单（防止越界改动无关核心代码）；
   - `verifyCmd`：交付后自动运行的验证命令（如 `npm test` / `node --test ...` / 静态校验脚本），失败时中枢会自动在同会话返修。
4. **善用批量并发与能力分流**：
   - 多个相互独立的子任务（或不同目录/不同模块）优先使用 **`dispatch_batch`** 一次性提交，中枢会自动按同目录写锁与并发槽最大化并行；
   - 写代码/改项目任务默认交由 Agent 工具（`workbuddy-acp` / `dsh-headless`）；
   - 纯文本分析、写文档、翻译、资料整理可标记 `taskType: "text" | "doc" | "translate"` 并传入 `outputFile`，在 `all_available` 下由高速 API 并行落盘。
5. **回收必看结构化回执，小改用追单**：
   - 任务完成后优先读取 `deliveryReceipt`（`changedFiles` 行数增减、`outOfScopeFiles` 越界告警、`verify` 结果、`durationSec`）；
   - 若核心逻辑已对、只需微调，务必调用 **`dispatch_followup(jobId, prompt)`** 复用原会话上下文返修，避免重开任务浪费 Token。

---

## 二、标准 4 步派活工作流

```text
Step 1: dispatch_status()
        └─ 确认模式、余额、空闲 Worker

Step 2: 拆单并派活
        ├─ 单任务 -> dispatch_task({ title, prompt, cwd, allowedPrefixes, verifyCmd, wait })
        └─ 多任务 -> dispatch_batch({ cwd, tasks: [...], wait })

Step 3: 读取 deliveryReceipt 验收
        ├─ outOfScopeFiles 非空 -> 人工检查或回滚越界文件
        ├─ verify.ok === false 或质量未达标 -> dispatch_followup({ jobId, prompt: "精确修改意见" })
        └─ 全部 PASS -> 进入 Step 4

Step 4: 向老板精炼汇报交付文件、改动统计、所耗工具/费用与大屏链接
```
