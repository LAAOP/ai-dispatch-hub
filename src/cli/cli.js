#!/usr/bin/env node
/**
 * 独立解耦 CLI 客户端：
 * 可被任何终端、脚本、CI 或不支持 MCP 的 AI 工具直接调用
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHubBaseUrl, hubRequest } from '../mcp/hub-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

function printHelp() {
  console.log(`ai-dispatch-hub CLI

用法:
  dispatch-cli status                          查看当前模式、所有 AI 状态与额度
  dispatch-cli probe [--deep] [--worker <id>]  刷新全部或指定 AI 登录态与余额
  dispatch-cli mode <free_only|free_first|all_available|pinned>
                                               切换全局费用/路由模式
  dispatch-cli run "<任务描述>" [选项]           提交派活任务
      --cwd <dir>          工作目录（默认当前目录）
      --type <auto|code|text|doc|translate>
      --mode <mode>        仅本次覆盖模式
      --worker <id>        显式指定工具 (workbuddy-acp / dsh-headless / deepseek-api)
      --model <id>         显式指定模型
      --verify "<cmd>"     交付后自动验收命令
      --repairs <n>        验收失败同会话最大自动返修次数（默认 2）
      --out <file>         纯文本 API 结果自动落盘文件路径
      --wait               同步等待任务完成并打印产出
  dispatch-cli job <jobId>                     查看指定任务详情与日志
  dispatch-cli cancel <jobId>                  取消指定任务
  dispatch-cli setup-mcp                       打印 Antigravity 与 Codex 的标准 MCP 接入配置`);
}

function parseFlags(args) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }

  const { pos, flags } = parseFlags(rest);

  if (cmd === 'setup-mcp') {
    const mcpCmdPath = path.join(ROOT_DIR, 'bin', 'dispatch-mcp.cmd').replace(/\\/g, '\\\\');
    const mcpCmdToml = path.join(ROOT_DIR, 'bin', 'dispatch-mcp.cmd');
    console.log('=== 1. Codex CLI (~/.codex/config.toml) 接入配置 ===');
    console.log(`[mcp_servers.ai_dispatch_hub]`);
    console.log(`command = "cmd.exe"`);
    console.log(`args = ["/c", "${mcpCmdToml.replace(/\\/g, '\\\\')}"]`);
    console.log(`[mcp_servers.ai_dispatch_hub.env]`);
    console.log(`DISPATCH_MCP_CALLER = "codex"\n`);
    console.log('=== 2. Antigravity / Claude / Cursor (mcp_config.json) 接入配置 ===');
    console.log(
      JSON.stringify(
        {
          mcpServers: {
            'ai-dispatch-hub': {
              command: 'cmd.exe',
              args: ['/c', mcpCmdPath.replace(/\\\\/g, '\\')],
              env: {
                DISPATCH_MCP_CALLER: 'antigravity',
              },
            },
          },
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'status') {
    const data = await hubRequest('/api/overview');
    console.log(`AI Dispatch Hub | ${getHubBaseUrl()}`);
    console.log(
      `模式: ${data.hub.mode} | 暂停: ${data.hub.paused} | 排队: ${data.hub.queueLength} | 今日完成: ${data.todayStats.succeededJobs}/${data.todayStats.totalJobs} | 今日估算付费: ¥${(data.todayStats.estimatedPaidCny || 0).toFixed(2)} / ¥${data.hub.dailyPaidBudgetCny}`
    );
    console.log('--- AI 工具状态 ---');
    for (const w of data.workers) {
      const lockTag = w.lockedByMode ? ' [纯免费模式锁定]' : '';
      console.log(
        `- ${w.id.padEnd(16)} | ${w.enabled ? 'ON ' : 'OFF'} | auth=${w.authStatus.padEnd(13)} | state=${w.status.padEnd(10)} | tier=${w.effectiveCostTier.padEnd(7)} | model=${w.model || 'default'} | ${w.quota?.label || ''}${lockTag}`
      );
      if (w.lastError) console.log(`    └─ 错误: ${w.lastError}`);
      for (const warn of w.warnings || []) console.log(`    └─ 提醒: ${warn}`);
    }
    return;
  }

  if (cmd === 'probe') {
    const url = flags.worker ? `/api/workers/${encodeURIComponent(flags.worker)}/probe` : '/api/probe';
    const res = await hubRequest(url, {
      method: 'POST',
      body: { verifyAuth: Boolean(flags.deep) },
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'mode') {
    const targetMode = pos[0];
    if (!targetMode) throw new Error('请指定模式: free_only | free_first | all_available | pinned');
    const res = await hubRequest('/api/mode', { method: 'POST', body: { mode: targetMode } });
    console.log(`已切换全局模式为: ${res.hub.mode}`);
    return;
  }

  if (cmd === 'run') {
    const prompt = pos.join(' ').trim();
    if (!prompt) throw new Error('请提供任务描述，例如: dispatch-cli run "编写单元测试" --wait');
    const payload = {
      prompt,
      cwd: flags.cwd ? path.resolve(flags.cwd) : process.cwd(),
      taskType: flags.type || 'auto',
      mode: flags.mode || undefined,
      targetWorker: flags.worker || undefined,
      model: flags.model || undefined,
      verifyCmd: flags.verify || undefined,
      maxRepairs: flags.repairs !== undefined ? Number(flags.repairs) : 2,
      outputFile: flags.out || undefined,
      wait: Boolean(flags.wait),
      caller: 'cli',
    };
    const res = await hubRequest('/api/jobs', { method: 'POST', body: payload });
    console.log(JSON.stringify(res.job, null, 2));
    if (res.job.status === 'failed') process.exit(1);
    return;
  }

  if (cmd === 'job') {
    const jobId = pos[0];
    if (!jobId) throw new Error('请提供 jobId');
    const res = await hubRequest(`/api/jobs/${encodeURIComponent(jobId)}`);
    console.log(JSON.stringify(res.job, null, 2));
    return;
  }

  if (cmd === 'cancel') {
    const jobId = pos[0];
    if (!jobId) throw new Error('请提供 jobId');
    const res = await hubRequest(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
    console.log(`已取消: ${res.job.id} (${res.job.status})`);
    return;
  }

  throw new Error(`未知子命令: ${cmd}（运行 --help 查看帮助）`);
}

main().catch((err) => {
  console.error(`[dispatch-cli] 错误: ${err.message}`);
  process.exit(1);
});
