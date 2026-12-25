import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BaseWorkerAdapter, WorkerAuthError } from '../src/adapters/base.js';
import { DispatchHub } from '../src/core/hub.js';
import { ROUTING_MODES } from '../src/core/policy.js';
import { createHubHttpServer } from '../src/server/http-server.js';

class MockWorker extends BaseWorkerAdapter {
  constructor(config, handler) {
    super(config);
    this.authStatus = 'authenticated';
    this.status = 'idle';
    this.handler = handler;
    this.calls = [];
  }

  async execute(job, ctx) {
    this.activeJobs += 1;
    this.currentJobIds.add(job.id);
    this.status = 'running';
    ctx.onStatus?.();
    this.calls.push({ id: job.id, prompt: job.prompt, sessionId: job.sessionId || '' });
    try {
      return await this.handler(job, ctx, this);
    } finally {
      this.activeJobs = Math.max(0, this.activeJobs - 1);
      this.currentJobIds.delete(job.id);
      if (this.activeJobs === 0 && this.status === 'running') this.status = 'idle';
      ctx.onStatus?.();
    }
  }
}

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dispatch-hub-test-'));
}

test('401 自动故障转移：free_first 自动切 DSH，free_only 严禁偷跑付费 DSH', async () => {
  const tmp = makeTmpDir();
  const wb = new MockWorker(
    {
      id: 'workbuddy-acp',
      name: 'WorkBuddy',
      adapter: 'workbuddy-acp',
      costTier: 'granted',
      priority: 100,
      capabilities: ['code', 'agent'],
    },
    async (_job, _ctx, self) => {
      self.authStatus = 'need_login';
      self.status = 'offline';
      throw new WorkerAuthError('401 鉴权失效');
    }
  );
  const dsh = new MockWorker(
    {
      id: 'dsh-headless',
      name: 'DSH',
      adapter: 'dsh-headless',
      costTier: 'paid',
      priority: 75,
      capabilities: ['code', 'agent'],
    },
    async () => ({ text: 'DSH 接力成功', modelUsed: 'deepseek-chat', estimatedCostCny: 0.05 })
  );

  const hub = new DispatchHub({ rootDir: tmp, dataDir: path.join(tmp, 'data'), workers: [wb, dsh], autoProbe: false });
  hub.setMode(ROUTING_MODES.FREE_FIRST);

  const job1 = hub.submitTask({ prompt: '重构代码模块', cwd: tmp, caller: 'test' });
  const done1 = await hub.waitForJob(job1.id, 5000);
  assert.equal(done1.status, 'succeeded');
  assert.equal(done1.assignedWorker, 'dsh-headless');
  assert.equal(done1.resultText, 'DSH 接力成功');

  // 切到纯免费模式，恢复 wb 探活后再次触发 401 -> 绝不能切到 paid DSH
  wb.authStatus = 'authenticated';
  wb.status = 'idle';
  hub.setMode(ROUTING_MODES.FREE_ONLY);
  const job2 = hub.submitTask({ prompt: '再写一个功能', cwd: tmp, caller: 'test' });
  const done2 = await hub.waitForJob(job2.id, 5000);
  assert.equal(done2.status, 'failed');
  assert.equal(dsh.calls.length, 1); // DSH 没被多调用一次

  await hub.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('同目录防覆盖写锁 + 自动验收同会话返修闭环', async () => {
  const tmp = makeTmpDir();
  const flagFile = path.join(tmp, 'ok.flag');
  let concurrentPeak = 0;
  let currentRunning = 0;

  const worker = new MockWorker(
    {
      id: 'dsh-headless',
      name: 'DSH',
      adapter: 'dsh-headless',
      costTier: 'free',
      priority: 100,
      maxConcurrency: 2,
      capabilities: ['code', 'agent'],
    },
    async (job) => {
      currentRunning += 1;
      concurrentPeak = Math.max(concurrentPeak, currentRunning);
      await new Promise((r) => setTimeout(r, 40));
      currentRunning -= 1;

      // 模拟：首轮不生成 flagFile 导致验收失败，第 2 轮同会话返修时生成 flagFile 通过验收
      if (job.sessionId === 'sess-1') {
        fs.writeFileSync(flagFile, 'fixed', 'utf8');
        return { text: '已返修通过', sessionId: 'sess-1' };
      }
      return { text: '首轮完成', sessionId: 'sess-1' };
    }
  );

  const hub = new DispatchHub({ rootDir: tmp, dataDir: path.join(tmp, 'data'), workers: [worker], autoProbe: false });
  hub.setMode(ROUTING_MODES.ALL_AVAILABLE);

  const verifyCmd = `node -e "process.exit(require('fs').existsSync('ok.flag') ? 0 : 1)"`;
  const j1 = hub.submitTask({ prompt: '修改仓库代码 1', cwd: tmp, verifyCmd, maxRepairs: 2 });
  const j2 = hub.submitTask({ prompt: '修改仓库代码 2', cwd: tmp });

  const [r1, r2] = await Promise.all([hub.waitForJob(j1.id, 10_000), hub.waitForJob(j2.id, 10_000)]);
  assert.equal(r1.status, 'succeeded');
  assert.equal(r1.repairs, 1);
  assert.equal(r2.status, 'succeeded');
  assert.equal(concurrentPeak, 1); // 同目录被写锁严格串行，防止互相覆盖

  await hub.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('HTTP Server 核心 REST API 联调', async () => {
  const tmp = makeTmpDir();
  const worker = new MockWorker(
    {
      id: 'mock-api',
      name: 'Mock API',
      adapter: 'openai-api',
      costTier: 'free',
      capabilities: ['text'],
    },
    async (job) => ({ text: `echo:${job.prompt}`, tokensIn: 10, tokensOut: 20 })
  );
  const hub = new DispatchHub({ rootDir: tmp, dataDir: path.join(tmp, 'data'), workers: [worker], autoProbe: false });
  const server = createHubHttpServer(hub, { publicDir: path.join(process.cwd(), 'public') });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const modeRes = await fetch(`${base}/api/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'free_only' }),
    }).then((r) => r.json());
    assert.equal(modeRes.hub.mode, 'free_only');

    const jobRes = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '翻译你好', taskType: 'text', wait: true }),
    }).then((r) => r.json());
    assert.equal(jobRes.job.status, 'succeeded');
    assert.equal(jobRes.job.resultText, 'echo:翻译你好');
    assert.equal(jobRes.job.deliveryReceipt.ok, true);

    // 批量并发派活测试
    const batchRes = await fetch(`${base}/api/jobs/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caller: 'antigravity',
        wait: true,
        tasks: [
          { title: '子任务 A', prompt: '总结 A', taskType: 'text' },
          { title: '子任务 B', prompt: '总结 B', taskType: 'text' },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(batchRes.done, true);
    assert.equal(batchRes.summary.succeeded, 2);

    // 同会话追单返修测试
    const followRes = await fetch(`${base}/api/jobs/${encodeURIComponent(jobRes.job.id)}/followup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '把语气改得更正式', wait: true }),
    }).then((r) => r.json());
    assert.equal(followRes.job.status, 'succeeded');
    assert.equal(followRes.job.parentJobId, jobRes.job.id);
    assert.equal(followRes.job.resultText, 'echo:把语气改得更正式');

    // 验证总成功率统计与一键重连接口
    const overview = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.ok(overview.totalStats.totalJobs >= 4);
    assert.equal(overview.workers[0].totalStats.successRate, 100);
    const reconn = await fetch(`${base}/api/workers/mock-api/reconnect`, { method: 'POST' }).then((r) => r.json());
    assert.equal(reconn.worker.id, 'mock-api');
  } finally {
    server.close();
    await hub.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
