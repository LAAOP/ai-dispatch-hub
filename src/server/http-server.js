import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error('请求体过大（上限 2MB）');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

/**
 * 独立本地 HTTP + SSE 服务（托管 Web Dashboard + 统一 REST API）
 */
export function createHubHttpServer(hub, { publicDir } = {}) {
  const staticRoot = publicDir || path.join(hub.rootDir, 'public');
  const sseClients = new Set();

  const onHubEvent = (evt) => {
    const frame = `event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  hub.on('event', onHubEvent);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // 健康检查
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'ai-dispatch-hub',
          pid: process.pid,
          mode: hub.mode,
          paused: hub.paused,
          workerCount: hub.workers.size,
        });
      }

      // 全景状态概览
      if (method === 'GET' && pathname === '/api/overview') {
        return sendJson(res, 200, hub.getOverview());
      }

      // SSE 实时推送流
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: init\ndata: ${JSON.stringify({ type: 'init', state: hub.getOverview() })}\n\n`);
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
            sseClients.delete(res);
          }
        }, 20_000);
        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      // 切换全局模式 / 暂停 / 预算
      if (method === 'POST' && pathname === '/api/mode') {
        const body = await readJsonBody(req);
        if (typeof body.mode === 'string') hub.setMode(body.mode);
        if (typeof body.paused === 'boolean') hub.setPaused(body.paused);
        if (body.dailyPaidBudgetCny !== undefined) hub.setDailyPaidBudget(body.dailyPaidBudgetCny);
        return sendJson(res, 200, hub.getOverview());
      }

      // 探活全部 Worker
      if (method === 'POST' && pathname === '/api/probe') {
        const body = await readJsonBody(req);
        const workers = await hub.probeAll({ verifyAuth: Boolean(body.verifyAuth) });
        return sendJson(res, 200, { workers });
      }

      // 列出 / 新增自定义 Worker
      if (method === 'GET' && pathname === '/api/workers') {
        return sendJson(res, 200, { workers: hub.getWorkerSnapshots() });
      }
      if (method === 'POST' && pathname === '/api/workers') {
        const body = await readJsonBody(req);
        const worker = await hub.addCustomWorker(body);
        return sendJson(res, 201, { worker });
      }

      // 单个 Worker 操作（更新配置、单独探活、一键重连、打开登录终端、删除自定义）
      const workerMatch = pathname.match(/^\/api\/workers\/([^/]+)(\/probe|\/reconnect|\/open-login)?$/);
      if (workerMatch) {
        const workerId = decodeURIComponent(workerMatch[1]);
        const sub = workerMatch[2] || '';
        if (method === 'POST' && sub === '/probe') {
          const body = await readJsonBody(req);
          const worker = await hub.probeWorker(workerId, { verifyAuth: Boolean(body.verifyAuth) });
          return sendJson(res, 200, { worker });
        }
        if (method === 'POST' && sub === '/reconnect') {
          const worker = await hub.reconnectWorker(workerId);
          return sendJson(res, 200, { worker });
        }
        if (method === 'POST' && sub === '/open-login') {
          const result = hub.openWorkerLoginTerminal(workerId);
          return sendJson(res, 200, result);
        }
        if (method === 'PATCH' && !sub) {
          const body = await readJsonBody(req);
          const worker = hub.updateWorkerConfig(workerId, body);
          return sendJson(res, 200, { worker });
        }
        if (method === 'DELETE' && !sub) {
          const result = await hub.removeCustomWorker(workerId);
          return sendJson(res, 200, result);
        }
      }

      // 批量任务提交与批次查询
      if (method === 'POST' && pathname === '/api/jobs/batch') {
        const body = await readJsonBody(req);
        const batch = hub.submitBatch(body);
        if (body.wait) {
          const summary = await hub.waitForBatch(batch.batchId, (body.timeoutSec || 900) * 1000);
          return sendJson(res, 200, summary);
        }
        return sendJson(res, 202, batch);
      }
      const batchMatch = pathname.match(/^\/api\/batches\/([^/]+)$/);
      if (batchMatch && method === 'GET') {
        const batchId = decodeURIComponent(batchMatch[1]);
        return sendJson(res, 200, hub.getBatch(batchId));
      }

      // 任务列表 / 提交新任务
      if (method === 'GET' && pathname === '/api/jobs') {
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '50', 10)));
        return sendJson(res, 200, { jobs: hub.store.listJobs(limit) });
      }
      if (method === 'POST' && pathname === '/api/jobs') {
        const body = await readJsonBody(req);
        const job = hub.submitTask(body);
        if (body.wait) {
          const finished = await hub.waitForJob(job.id, (body.timeoutSec || 600) * 1000);
          return sendJson(res, 200, { job: finished });
        }
        return sendJson(res, 202, { job });
      }

      // 单个任务查询 / 取消 / 同会话追单返修
      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)(\/cancel|\/followup)?$/);
      if (jobMatch) {
        const jobId = decodeURIComponent(jobMatch[1]);
        const sub = jobMatch[2] || '';
        if (method === 'GET' && !sub) {
          const job = hub.getJob(jobId);
          if (!job) return sendJson(res, 404, { error: '任务不存在' });
          return sendJson(res, 200, { job });
        }
        if (method === 'POST' && sub === '/cancel') {
          const job = await hub.cancelJob(jobId);
          return sendJson(res, 200, { job });
        }
        if (method === 'POST' && sub === '/followup') {
          const body = await readJsonBody(req);
          const job = hub.followupJob(jobId, body);
          if (body.wait) {
            const finished = await hub.waitForJob(job.id, (body.timeoutSec || 600) * 1000);
            return sendJson(res, 200, { job: finished });
          }
          return sendJson(res, 202, { job });
        }
      }

      // 静态前端页面托管（仅允许读取 publicDir 内部文件，防路径穿越）
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const fullPath = path.resolve(staticRoot, rel);
        if (!fullPath.startsWith(path.resolve(staticRoot))) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }
        if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          const ext = path.extname(fullPath).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          fs.createReadStream(fullPath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: `Not Found: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 400, { error: err?.message || String(err) });
    }
  });

  server.on('close', () => {
    hub.off('event', onHubEvent);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  });

  return server;
}
