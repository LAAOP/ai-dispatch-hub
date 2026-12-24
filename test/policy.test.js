import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getEffectiveCostTier,
  inferTaskType,
  ROUTING_MODES,
  selectWorker,
} from '../src/core/policy.js';

function makeWorkers() {
  return [
    {
      id: 'workbuddy-acp',
      name: 'WorkBuddy',
      adapter: 'workbuddy-acp',
      enabled: true,
      costTier: 'granted',
      priority: 100,
      maxConcurrency: 1,
      activeJobs: 0,
      capabilities: ['code', 'agent', 'text', 'doc'],
      model: 'deepseek-v4.1-flash',
      freeModel: 'hy4flash-free',
      authStatus: 'authenticated',
      status: 'idle',
      quota: {},
    },
    {
      id: 'dsh-headless',
      name: 'DSH',
      adapter: 'dsh-headless',
      enabled: true,
      costTier: 'paid',
      priority: 75,
      maxConcurrency: 2,
      activeJobs: 0,
      capabilities: ['code', 'agent', 'text', 'doc'],
      model: 'deepseek-chat',
      authStatus: 'authenticated',
      status: 'idle',
      quota: { grantedBalance: 0, toppedUpBalance: 22.42 },
    },
    {
      id: 'deepseek-api',
      name: 'DeepSeek API',
      adapter: 'openai-api',
      enabled: true,
      costTier: 'paid',
      priority: 60,
      maxConcurrency: 4,
      activeJobs: 0,
      capabilities: ['text', 'doc', 'translate', 'analyze'],
      model: 'deepseek-chat',
      authStatus: 'authenticated',
      status: 'idle',
      quota: { grantedBalance: 0, toppedUpBalance: 22.42 },
    },
  ];
}

test('纯免费模式严格锁死无赠送余额的付费工具', () => {
  const workers = makeWorkers();
  workers[0].authStatus = 'need_login'; // WorkBuddy 掉登录

  const res = selectWorker(workers, {
    mode: ROUTING_MODES.FREE_ONLY,
    prompt: '重构 src/app.js 的路由模块',
  });
  assert.equal(res.selected, null);
  assert.equal(res.hasBusyCandidate, false);
  const dshReason = res.reasons.find((r) => r.workerId === 'dsh-headless');
  assert.match(dshReason.reason, /纯免费模式/);
});

test('当 DeepSeek 官方赠送余额 > 0 时，动态识别为 granted 并允许纯免费模式调度', () => {
  const workers = makeWorkers();
  workers[0].authStatus = 'need_login';
  workers[1].quota.grantedBalance = 5.0; // 有 5 元赠送额度

  assert.equal(getEffectiveCostTier(workers[1]), 'granted');
  const res = selectWorker(workers, {
    mode: ROUTING_MODES.FREE_ONLY,
    prompt: '写一个单元测试脚本',
  });
  assert.equal(res.selected?.id, 'dsh-headless');
});

test('免费优先模式：免费工具空闲时首选 WorkBuddy，401/忙碌时溢流到 DSH', () => {
  const workers = makeWorkers();
  const r1 = selectWorker(workers, { mode: ROUTING_MODES.FREE_FIRST, prompt: '修复登录 bug' });
  assert.equal(r1.selected?.id, 'workbuddy-acp');

  workers[0].activeJobs = 1; // WorkBuddy 忙碌
  const r2 = selectWorker(workers, { mode: ROUTING_MODES.FREE_FIRST, prompt: '修复登录 bug' });
  assert.equal(r2.selected?.id, 'dsh-headless');
});

test('全开并发模式：纯文本/翻译任务分流给高并发 API，代码任务路由给 Agent', () => {
  const workers = makeWorkers();
  assert.equal(inferTaskType('请把这份文档翻译成中文并总结要点', 'auto'), 'text');
  assert.equal(inferTaskType('重构登录接口并补充单元测试', 'auto'), 'code');

  const textRes = selectWorker(workers, {
    mode: ROUTING_MODES.ALL_AVAILABLE,
    prompt: '请把这段产品文档翻译为中文并做摘要分析',
  });
  assert.equal(textRes.selected?.id, 'deepseek-api');

  const codeRes = selectWorker(workers, {
    mode: ROUTING_MODES.ALL_AVAILABLE,
    prompt: '修复仓库里的路由 bug 并运行测试',
  });
  assert.equal(codeRes.selected?.id, 'workbuddy-acp');
});

test('超出每日付费预算上限时触发付费熔断，但仍允许免费工具工作', () => {
  const workers = makeWorkers();
  workers[0].model = 'hy4flash-free'; // 零积分模型
  assert.equal(getEffectiveCostTier(workers[0]), 'free');

  const rPaidBlocked = selectWorker(workers, {
    mode: ROUTING_MODES.ALL_AVAILABLE,
    prompt: '翻译这段文章',
    targetWorker: 'deepseek-api',
    budgetExceeded: true,
  });
  assert.equal(rPaidBlocked.selected, null);

  const rFreeAllowed = selectWorker(workers, {
    mode: ROUTING_MODES.ALL_AVAILABLE,
    prompt: '写个脚本',
    budgetExceeded: true,
  });
  assert.equal(rFreeAllowed.selected?.id, 'workbuddy-acp');
});
