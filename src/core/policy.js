export const ROUTING_MODES = {
  FREE_ONLY: 'free_only',
  FREE_FIRST: 'free_first',
  ALL_AVAILABLE: 'all_available',
  PINNED: 'pinned',
};

export const VALID_MODES = new Set(Object.values(ROUTING_MODES));

const CODE_KEYWORDS = [
  '代码', '重构', 'bug', '修复', '测试', '前端', '后端', '脚本', '组件', '接口', '仓库', 'git',
  'html', 'css', 'js', 'ts', 'python', 'node', 'npm', 'refactor', 'fix', 'implement', 'test', 'build', 'debug',
];

const TEXT_KEYWORDS = [
  '翻译', '总结', '摘要', '润色', '大纲', '文案', '文档', '分析', '对比', '整理', '起草', '报告',
  'translate', 'summarize', 'summary', 'document', 'analyze', 'outline', 'draft', 'review text',
];

/**
 * 自动推断任务类型（code | text）
 */
export function inferTaskType(prompt = '', explicitType = 'auto') {
  const norm = String(explicitType || 'auto').toLowerCase();
  if (norm && norm !== 'auto') return norm;
  const lower = String(prompt).toLowerCase();
  let codeScore = 0;
  let textScore = 0;
  for (const kw of CODE_KEYWORDS) if (lower.includes(kw)) codeScore += 1;
  for (const kw of TEXT_KEYWORDS) if (lower.includes(kw)) textScore += 1;
  if (textScore > codeScore && codeScore === 0) return 'text';
  return 'code';
}

/**
 * 计算某个 Worker 当前的「实际费用层级」：
 * - free: 永久免费（含零积分模型）
 * - granted: 官方赠送积分 / 赠送余额 > 0
 * - paid: 会消耗用户充值余额
 */
export function getEffectiveCostTier(workerSnapshot) {
  if (!workerSnapshot) return 'paid';
  if (workerSnapshot.costTier === 'free') return 'free';

  // 若 Worker 当前模型是明确的零积分模型（如 WorkBuddy hy4flash-free）
  if (
    workerSnapshot.model &&
    workerSnapshot.freeModel &&
    workerSnapshot.model === workerSnapshot.freeModel
  ) {
    return 'free';
  }

  // 若有实时精确余额且官方赠送余额 > 0，优先消耗的是赠送额度，视为 granted
  const q = workerSnapshot.quota || {};
  if (typeof q.grantedBalance === 'number' && q.grantedBalance > 0) {
    return 'granted';
  }

  if (workerSnapshot.costTier === 'granted') {
    return 'granted';
  }
  return 'paid';
}

/**
 * 判断 Worker 在当前模式与预算下是否允许被派活，返回 { eligible, reason, effectiveTier, busy }
 */
export function evaluateWorkerEligibility(
  workerSnapshot,
  {
    mode = ROUTING_MODES.FREE_FIRST,
    taskType = 'code',
    targetWorker = '',
    allowPaidOverride = false,
    budgetExceeded = false,
    excludeWorkerIds = [],
  } = {}
) {
  const effectiveTier = getEffectiveCostTier(workerSnapshot);

  if (excludeWorkerIds.includes(workerSnapshot.id)) {
    return { eligible: false, busy: false, effectiveTier, reason: '本次调度已跳过/已尝试失败' };
  }

  if (!workerSnapshot.enabled) {
    return { eligible: false, busy: false, effectiveTier, reason: '已手动禁用' };
  }

  if (targetWorker && workerSnapshot.id !== targetWorker) {
    return { eligible: false, busy: false, effectiveTier, reason: `已指定其他工具 (${targetWorker})` };
  }

  // 鉴权 / 安装 / 额度熔断检查
  if (workerSnapshot.authStatus === 'not_installed') {
    return { eligible: false, busy: false, effectiveTier, reason: '未检测到本地 CLI/配置' };
  }
  if (workerSnapshot.authStatus === 'need_login' || workerSnapshot.authStatus === 'invalid_key') {
    return { eligible: false, busy: false, effectiveTier, reason: '未登录或密钥失效，需重新登录' };
  }
  if (workerSnapshot.status === 'quota_exhausted') {
    return { eligible: false, busy: false, effectiveTier, reason: '额度已耗尽（等待重置或充值）' };
  }
  if (workerSnapshot.cooldownUntil && Date.now() < workerSnapshot.cooldownUntil) {
    const leftSec = Math.ceil((workerSnapshot.cooldownUntil - Date.now()) / 1000);
    return { eligible: false, busy: true, effectiveTier, reason: `限流冷却中（剩余 ${leftSec}s）` };
  }

  // 付费策略保护
  const isPaid = effectiveTier === 'paid';
  if (isPaid && mode === ROUTING_MODES.FREE_ONLY && !allowPaidOverride) {
    return { eligible: false, busy: false, effectiveTier, reason: '纯免费模式已锁死付费 API/余额' };
  }
  if (isPaid && budgetExceeded && !allowPaidOverride) {
    return { eligible: false, busy: false, effectiveTier, reason: '已达今日付费预算上限，触发费用熔断' };
  }

  // 能力匹配检查（非显式指定时，代码工程任务不派给纯文本聊天 API）
  const caps = new Set(workerSnapshot.capabilities || []);
  if (!targetWorker && taskType === 'code' && !caps.has('code') && !caps.has('agent')) {
    return { eligible: false, busy: false, effectiveTier, reason: '纯文本 API 不具备本地代码读写 Agent 能力' };
  }

  // 并发槽检查
  const running = workerSnapshot.activeJobs || 0;
  const maxConc = Math.max(1, workerSnapshot.maxConcurrency || 1);
  if (running >= maxConc) {
    return { eligible: false, busy: true, effectiveTier, reason: `运行中 (${running}/${maxConc})，等待空闲槽` };
  }

  return { eligible: true, busy: false, effectiveTier, reason: '就绪可派活' };
}

/**
 * 根据模式、费用层级、能力匹配与优先级选出最佳 Worker
 * 返回 { selected, candidates, reasons, hasBusyCandidate }
 */
export function selectWorker(workerSnapshots, options = {}) {
  const mode = VALID_MODES.has(options.mode) ? options.mode : ROUTING_MODES.FREE_FIRST;
  const taskType = inferTaskType(options.prompt, options.taskType);
  const evaluations = workerSnapshots.map((w) => ({
    worker: w,
    eval: evaluateWorkerEligibility(w, { ...options, mode, taskType }),
  }));

  const eligible = evaluations.filter((item) => item.eval.eligible);
  const hasBusyCandidate = evaluations.some((item) => item.eval.busy);

  const tierScore = (tier) => {
    if (mode === ROUTING_MODES.FREE_FIRST || mode === ROUTING_MODES.FREE_ONLY) {
      if (tier === 'free') return 300;
      if (tier === 'granted') return 200;
      return 50;
    }
    // all_available 模式下轻微偏好免费但主要看能力与优先级
    if (tier === 'free') return 30;
    if (tier === 'granted') return 20;
    return 0;
  };

  const capabilityScore = (w) => {
    const caps = new Set(w.capabilities || []);
    if (taskType === 'code') {
      return (caps.has('agent') ? 80 : 0) + (caps.has('code') ? 40 : 0);
    }
    // 纯文本 / 文档 / 翻译 / 分析任务：同费用层级下高并发 API 优先承接，把稀缺 Agent 并发槽留给写代码
    if (['text', 'doc', 'translate', 'analyze'].includes(taskType)) {
      const isApi = w.adapter === 'openai-api';
      const apiBonus = mode === ROUTING_MODES.ALL_AVAILABLE ? 100 : 60;
      return (caps.has(taskType) ? 40 : 0) + (isApi ? apiBonus : 0);
    }
    return 0;
  };

  eligible.sort((a, b) => {
    const scoreA =
      tierScore(a.eval.effectiveTier) +
      capabilityScore(a.worker) +
      (a.worker.priority || 0) -
      (a.worker.activeJobs || 0) * 25;
    const scoreB =
      tierScore(b.eval.effectiveTier) +
      capabilityScore(b.worker) +
      (b.worker.priority || 0) -
      (b.worker.activeJobs || 0) * 25;
    return scoreB - scoreA;
  });

  return {
    taskType,
    selected: eligible[0]?.worker || null,
    candidates: eligible.map((e) => e.worker.id),
    hasBusyCandidate,
    reasons: evaluations.map((e) => ({
      workerId: e.worker.id,
      name: e.worker.name,
      eligible: e.eval.eligible,
      busy: e.eval.busy,
      effectiveTier: e.eval.effectiveTier,
      reason: e.eval.reason,
    })),
  };
}
