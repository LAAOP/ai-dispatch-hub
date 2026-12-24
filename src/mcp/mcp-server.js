#!/usr/bin/env node
/**
 * 标准解耦 MCP Server (JSON-RPC 2.0 over stdio)
 * - Antigravity、Codex CLI、Claude Code、Cursor 等任意 MCP 客户端均可共用同一套配置
 * - 所有状态与派活请求统一代理到本地独立运行的 AI Dispatch Hub（未启动时自动拉起）
 */
import { getHubBaseUrl, hubRequest } from './hub-client.js';

const SERVER_INFO = {
  name: 'ai-dispatch-hub',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'dispatch_status',
    description:
      '查看 AI 派活中枢的实时全景状态：全局费用模式（纯免费/免费优先/全开并发）、所有 AI 工具（WorkBuddy/DSH/DeepSeek API 等）的登录状态、空闲/运行状态、当前模型、免费赠送与付费余额以及排队情况。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_task',
    description:
      '向 AI 派活中枢提交任务，自动根据当前模式、登录态、额度与能力路由给最合适的空闲 AI（支持写代码、纯文本分析、写文档、翻译、自动验收与同会话返修）。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '完整任务指令' },
        cwd: { type: 'string', description: '目标工作目录绝对路径（写代码任务建议必传）' },
        taskType: {
          type: 'string',
          enum: ['auto', 'code', 'text', 'doc', 'translate', 'analyze'],
          description: '任务类型，默认 auto 自动推断',
        },
        mode: {
          type: 'string',
          enum: ['free_only', 'free_first', 'all_available', 'pinned'],
          description: '可选：覆盖本次派活的费用模式（留空则跟随中枢全局模式）',
        },
        targetWorker: {
          type: 'string',
          description: '可选：显式指定派给某个 Worker ID（如 workbuddy-acp、dsh-headless、deepseek-api）',
        },
        model: { type: 'string', description: '可选：覆盖本次使用的模型 ID' },
        verifyCmd: { type: 'string', description: '可选：交付后执行的自动验收命令（exit 0 为通过）' },
        maxRepairs: { type: 'integer', description: '验收失败后的同会话最大自动返修轮数（默认 2）' },
        outputFile: { type: 'string', description: '可选：纯文本/文档 API 任务结果自动落盘文件路径' },
        wait: {
          type: 'boolean',
          description: '是否同步等待任务完成后再返回结果（默认 false，异步返回 jobId）',
        },
        timeoutSec: { type: 'integer', description: '任务超时秒数（默认 600）' },
        caller: { type: 'string', description: '调用方标识（例如 antigravity 或 codex）' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_job',
    description: '查询指定任务 jobId 的最新状态、执行工具、实时日志尾部与交付产出。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '由 dispatch_task 返回的 jobId' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_cancel',
    description: '取消排队中或正在运行的指定任务。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '要取消的 jobId' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_set_mode',
    description: '切换 AI 派活中枢的全局费用模式（free_only 纯免费 / free_first 免费优先 / all_available 全开并发 / pinned 仅指定），或暂停/恢复派活。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['free_only', 'free_first', 'all_available', 'pinned'] },
        paused: { type: 'boolean', description: '是否暂停派活队列' },
        dailyPaidBudgetCny: { type: 'number', description: '可选：设置每日付费 API 预算上限（元）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_probe',
    description: '立即刷新所有（或指定）AI 工具的登录态、模型清单与剩余额度/余额。',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: { type: 'string', description: '可选：只探测指定 Worker ID，留空探测全部' },
        verifyAuth: { type: 'boolean', description: '是否发极短测试消息深度验证登录态（默认 false）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_dashboard_url',
    description: '获取 AI 派活中枢的本地实时可视化 Web 控制台地址并确保服务已运行。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'dispatch_status') {
    const overview = await hubRequest('/api/overview');
    const summary = {
      dashboardUrl: getHubBaseUrl(),
      hub: overview.hub,
      todayStats: overview.todayStats,
      workers: overview.workers.map((w) => ({
        id: w.id,
        name: w.name,
        enabled: w.enabled,
        authStatus: w.authStatus,
        status: w.status,
        effectiveCostTier: w.effectiveCostTier,
        lockedByMode: w.lockedByMode,
        model: w.model,
        activeJobs: `${w.activeJobs}/${w.maxConcurrency}`,
        quota: w.quota?.label || '',
        warnings: w.warnings,
        lastError: w.lastError,
      })),
      recentJobs: overview.jobs.slice(0, 10).map((j) => ({
        id: j.id,
        title: j.title,
        status: j.status,
        worker: j.assignedWorker,
        caller: j.caller,
        createdAt: j.createdAt,
      })),
    };
    return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }] };
  }

  if (name === 'dispatch_task') {
    const res = await hubRequest('/api/jobs', {
      method: 'POST',
      body: {
        ...args,
        caller: args.caller || process.env.DISPATCH_MCP_CALLER || 'mcp-client',
      },
      timeoutMs: Math.max(60, (args.timeoutSec || 600) + 30) * 1000,
    });
    return { content: [{ type: 'text', text: JSON.stringify(res.job, null, 2) }] };
  }

  if (name === 'dispatch_job') {
    const res = await hubRequest(`/api/jobs/${encodeURIComponent(args.jobId)}`);
    return { content: [{ type: 'text', text: JSON.stringify(res.job, null, 2) }] };
  }

  if (name === 'dispatch_cancel') {
    const res = await hubRequest(`/api/jobs/${encodeURIComponent(args.jobId)}/cancel`, { method: 'POST' });
    return { content: [{ type: 'text', text: JSON.stringify(res.job, null, 2) }] };
  }

  if (name === 'dispatch_set_mode') {
    const overview = await hubRequest('/api/mode', { method: 'POST', body: args });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: true, hub: overview.hub, dashboardUrl: getHubBaseUrl() }, null, 2),
        },
      ],
    };
  }

  if (name === 'dispatch_probe') {
    const pathUrl = args.workerId
      ? `/api/workers/${encodeURIComponent(args.workerId)}/probe`
      : '/api/probe';
    const res = await hubRequest(pathUrl, {
      method: 'POST',
      body: { verifyAuth: Boolean(args.verifyAuth) },
    });
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'dispatch_dashboard_url') {
    const health = await hubRequest('/api/health');
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ dashboardUrl: getHubBaseUrl(), health }, null, 2),
        },
      ],
    };
  }

  throw new Error(`未知工具: ${name}`);
}

/**
 * 传输层：自动兼容 NDJSON (newline-delimited JSON-RPC) 与 Content-Length LSP 风格帧
 */
let useHeaderFraming = false;

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  if (useHeaderFraming) {
    const bytes = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // 通知（无 id）无需响应
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVer = params?.protocolVersion || '2024-11-05';
      return writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVer,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
    }

    if (method === 'ping') {
      return writeMessage({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return writeMessage({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return writeMessage({
        jsonrpc: '2.0',
        id,
        result,
      });
    }

    return writeMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    return writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }],
      },
    });
  }
}

export function startMcpStdioServer() {
  let buffer = Buffer.alloc(0);

  const processBuffer = () => {
    while (buffer.length > 0) {
      // 跳过前导空白
      const strPreview = buffer.toString('utf8', 0, Math.min(buffer.length, 64));
      if (/^Content-Length:/i.test(strPreview.trimStart())) {
        useHeaderFraming = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const header = buffer.slice(0, headerEnd).toString('utf8');
        const match = header.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.slice(headerEnd + 4);
          continue;
        }
        const len = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + len) return;
        const bodyStr = buffer.slice(bodyStart, bodyStart + len).toString('utf8');
        buffer = buffer.slice(bodyStart + len);
        try {
          handleRpcMessage(JSON.parse(bodyStr));
        } catch {
          // ignore malformed
        }
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) return;
        const line = buffer.slice(0, nlIdx).toString('utf8').trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        try {
          handleRpcMessage(JSON.parse(line));
        } catch {
          // ignore malformed
        }
      }
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    processBuffer();
  });
}

// 仅当直接运行本脚本时启动 stdio 服务
if (process.argv[1] && process.argv[1].endsWith('mcp-server.js')) {
  startMcpStdioServer();
}
