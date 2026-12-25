#!/usr/bin/env node
/**
 * 标准解耦 MCP Server (JSON-RPC 2.0 over stdio)
 * - Antigravity、Codex CLI、Claude Code、Cursor 等任意 MCP 客户端均可共用同一套配置
 * - 专为「主 AI 包工头」优化：支持批量并发派活、同会话追单返修、结构化 Git Diff 交付回执
 */
import { getHubBaseUrl, hubRequest } from './hub-client.js';

const SERVER_INFO = {
  name: 'ai-dispatch-hub',
  version: '1.1.0',
};

const TOOLS = [
  {
    name: 'dispatch_status',
    description:
      '【派活前必调】查看 AI 派活中枢实时状态：老板当前设定的费用模式（free_only/free_first/all_available/pinned）、日预算、每个 AI 工具的登录态、空闲/运行中任务、模型与真实余额。请严格遵守当前模式，切勿在 free_only 下私自切付费模式。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'dispatch_task',
    description:
      '派发单个任务给最合适的空闲 AI。写代码任务建议传 cwd、allowedPrefixes（防越界改文件）与 verifyCmd（自动验收并同会话返修）；纯文本/文档/翻译任务可传 outputFile 直接落盘。返回结构化交付回执（含 changedFiles 与 verify 结果）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简短任务标题（展示在老板监控大屏上）' },
        prompt: { type: 'string', description: '完整、清晰、自包含的任务指令' },
        cwd: { type: 'string', description: '目标工作目录绝对路径（写代码任务强烈建议必传）' },
        taskType: {
          type: 'string',
          enum: ['auto', 'code', 'text', 'doc', 'translate', 'analyze'],
          description: '任务类型，默认 auto 自动推断',
        },
        targetWorker: {
          type: 'string',
          description: '可选：显式指定派给某个 Worker ID（如 workbuddy-acp、opencode-cli、tencent-tokenhub、dsh-headless）',
        },
        model: { type: 'string', description: '可选：覆盖本次使用的模型 ID' },
        verifyCmd: { type: 'string', description: '可选：交付后自动验收命令（exit 0 通过，失败自动同会话返修）' },
        maxRepairs: { type: 'integer', description: '验收失败后同会话最大自动返修次数（默认 2）' },
        allowedPrefixes: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：允许修改的相对路径前缀白名单（如 ["src/utils/", "test/"]），用于越界审计',
        },
        outputFile: { type: 'string', description: '可选：纯文本/文档 API 任务结果自动落盘路径' },
        wait: { type: 'boolean', description: '是否同步等待完成并返回结构化回执（默认 false，异步返回 jobId）' },
        timeoutSec: { type: 'integer', description: '任务超时秒数（默认 600）' },
        caller: { type: 'string', description: '调用方标识（默认自动取 DISPATCH_MCP_CALLER）' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_batch',
    description:
      '【推荐用于多子任务并发】一次性提交多个独立子任务，由中枢按当前模式、并发槽与同目录写锁自动最大化并行调度。传 wait=true 可直接等待整批完成并拿到每条任务的结构化交付回执。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '整批默认工作目录（单任务可覆盖）' },
        wait: { type: 'boolean', description: '是否等待整批任务全部完成后汇总返回（默认 false）' },
        timeoutSec: { type: 'integer', description: '整批等待超时秒数（默认 900）' },
        caller: { type: 'string', description: '调用方标识' },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              prompt: { type: 'string' },
              cwd: { type: 'string' },
              taskType: { type: 'string', enum: ['auto', 'code', 'text', 'doc', 'translate', 'analyze'] },
              targetWorker: { type: 'string' },
              model: { type: 'string' },
              verifyCmd: { type: 'string' },
              maxRepairs: { type: 'integer' },
              allowedPrefixes: { type: 'array', items: { type: 'string' } },
              outputFile: { type: 'string' },
            },
            required: ['prompt'],
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_batch_status',
    description: '查询批量派活 batchId 的整体进度、成功/失败数与每条子任务的结构化交付回执。',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: { type: 'string', description: '由 dispatch_batch 返回的 batchId' },
      },
      required: ['batchId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_followup',
    description:
      '【同会话追单返修】针对某个已完成/未达预期的 jobId，复用其原 Worker 与原会话上下文（sessionId）继续下达修改指令，无需重传整份背景，省时省 Token。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '原任务 jobId' },
        prompt: { type: 'string', description: '精准的补充修改或返修要求' },
        verifyCmd: { type: 'string', description: '可选：覆盖验收命令' },
        maxRepairs: { type: 'integer', description: '可选：覆盖返修轮数' },
        wait: { type: 'boolean', description: '是否同步等待完成并返回回执（默认 true）' },
        timeoutSec: { type: 'integer', description: '超时秒数（默认 600）' },
      },
      required: ['jobId', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_job',
    description:
      '查询单个任务 jobId 的状态与结构化交付回执（含 changedFiles 文件改动行数统计、outOfScopeFiles、verify 结果、尾部日志）。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '任务 jobId' },
        includeFullLogs: { type: 'boolean', description: '是否包含完整日志（默认 false，仅返回尾部 25 行以节省上下文）' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_cancel',
    description: '中止指定排队中或正在运行的任务。',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_set_mode',
    description:
      '仅在用户明确要求时切换中枢模式（free_only / free_first / all_available / pinned）或暂停/调整预算。平时请勿擅自替用户从免费模式切换到付费模式。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['free_only', 'free_first', 'all_available', 'pinned'] },
        paused: { type: 'boolean' },
        dailyPaidBudgetCny: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_probe',
    description: '刷新全部或指定 AI 工具的登录态、模型清单与真实余额。',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: { type: 'string' },
        verifyAuth: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_dashboard_url',
    description: '确保调度中枢正在运行，并返回供老板监工查看的本地 Web 大屏地址。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function compactJobForAi(job, includeFullLogs = false) {
  if (!job) return null;
  const logs = Array.isArray(job.logs) ? job.logs : [];
  return {
    id: job.id,
    batchId: job.batchId || undefined,
    parentJobId: job.parentJobId || undefined,
    title: job.title,
    status: job.status,
    mode: job.mode,
    assignedWorker: job.assignedWorker,
    assignedWorkerName: job.assignedWorkerName,
    deliveryReceipt: job.deliveryReceipt || null,
    recentLogs: includeFullLogs ? logs : logs.slice(-25),
  };
}

async function handleToolCall(name, args = {}) {
  const defaultCaller = process.env.DISPATCH_MCP_CALLER || 'mcp-client';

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
        capabilities: w.capabilities,
        concurrency: `${w.activeJobs}/${w.maxConcurrency}`,
        activeTask: w.activeTaskInfo || null,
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
        changedFilesCount: (j.changedFiles || []).length,
        createdAt: j.createdAt,
      })),
    };
    return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }] };
  }

  if (name === 'dispatch_task') {
    const res = await hubRequest('/api/jobs', {
      method: 'POST',
      body: { ...args, caller: args.caller || defaultCaller },
      timeoutMs: Math.max(60, (args.timeoutSec || 600) + 30) * 1000,
    });
    return { content: [{ type: 'text', text: JSON.stringify(compactJobForAi(res.job), null, 2) }] };
  }

  if (name === 'dispatch_batch') {
    const res = await hubRequest('/api/jobs/batch', {
      method: 'POST',
      body: { ...args, caller: args.caller || defaultCaller },
      timeoutMs: Math.max(60, (args.timeoutSec || 900) + 30) * 1000,
    });
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'dispatch_batch_status') {
    const res = await hubRequest(`/api/batches/${encodeURIComponent(args.batchId)}`);
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'dispatch_followup') {
    const wait = args.wait !== false;
    const res = await hubRequest(`/api/jobs/${encodeURIComponent(args.jobId)}/followup`, {
      method: 'POST',
      body: { ...args, wait, caller: args.caller || defaultCaller },
      timeoutMs: Math.max(60, (args.timeoutSec || 600) + 30) * 1000,
    });
    return { content: [{ type: 'text', text: JSON.stringify(compactJobForAi(res.job), null, 2) }] };
  }

  if (name === 'dispatch_job') {
    const res = await hubRequest(`/api/jobs/${encodeURIComponent(args.jobId)}`);
    return {
      content: [{ type: 'text', text: JSON.stringify(compactJobForAi(res.job, Boolean(args.includeFullLogs)), null, 2) }],
    };
  }

  if (name === 'dispatch_cancel') {
    const res = await hubRequest(`/api/jobs/${encodeURIComponent(args.jobId)}/cancel`, { method: 'POST' });
    return { content: [{ type: 'text', text: JSON.stringify(compactJobForAi(res.job), null, 2) }] };
  }

  if (name === 'dispatch_set_mode') {
    const overview = await hubRequest('/api/mode', { method: 'POST', body: args });
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, hub: overview.hub, dashboardUrl: getHubBaseUrl() }, null, 2) }],
    };
  }

  if (name === 'dispatch_probe') {
    const pathUrl = args.workerId ? `/api/workers/${encodeURIComponent(args.workerId)}/probe` : '/api/probe';
    const res = await hubRequest(pathUrl, { method: 'POST', body: { verifyAuth: Boolean(args.verifyAuth) } });
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'dispatch_dashboard_url') {
    const health = await hubRequest('/api/health');
    return { content: [{ type: 'text', text: JSON.stringify({ dashboardUrl: getHubBaseUrl(), health }, null, 2) }] };
  }

  throw new Error(`未知工具: ${name}`);
}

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
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const clientVer = params?.protocolVersion || '2024-11-05';
      return writeMessage({
        jsonrpc: '2.0',
        id,
        result: { protocolVersion: clientVer, capabilities: { tools: {} }, serverInfo: SERVER_INFO },
      });
    }
    if (method === 'ping') return writeMessage({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return writeMessage({ jsonrpc: '2.0', id, result });
    }
    return writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    return writeMessage({
      jsonrpc: '2.0',
      id,
      result: { isError: true, content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }] },
    });
  }
}

export function startMcpStdioServer() {
  let buffer = Buffer.alloc(0);

  const processBuffer = () => {
    while (buffer.length > 0) {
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
          // ignore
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
          // ignore
        }
      }
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    processBuffer();
  });
}

if (process.argv[1] && process.argv[1].endsWith('mcp-server.js')) {
  startMcpStdioServer();
}
