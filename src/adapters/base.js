export class WorkerAuthError extends Error {
  constructor(message, raw = null) {
    super(message);
    this.name = 'WorkerAuthError';
    this.code = 'AUTH_REQUIRED';
    this.raw = raw;
  }
}

export class WorkerQuotaError extends Error {
  constructor(message, raw = null) {
    super(message);
    this.name = 'WorkerQuotaError';
    this.code = 'QUOTA_EXHAUSTED';
    this.raw = raw;
  }
}

export class WorkerRateLimitError extends Error {
  constructor(message, cooldownSec = 60, raw = null) {
    super(message);
    this.name = 'WorkerRateLimitError';
    this.code = 'RATE_LIMITED';
    this.cooldownSec = cooldownSec;
    this.raw = raw;
  }
}

/**
 * 所有 AI 工具适配器的统一基类
 */
export class BaseWorkerAdapter {
  constructor(config) {
    this.id = config.id;
    this.name = config.name || config.id;
    this.adapter = config.adapter;
    this.enabled = config.enabled !== false;
    this.costTier = config.costTier || 'paid'; // free | granted | paid
    this.priority = Number.isFinite(config.priority) ? config.priority : 50;
    this.maxConcurrency = Math.max(1, Number.parseInt(config.maxConcurrency, 10) || 1);
    this.capabilities = Array.isArray(config.capabilities) ? [...config.capabilities] : ['text'];
    this.model = config.model || '';
    this.freeModel = config.freeModel || '';
    this.notes = config.notes || '';
    this.isCustom = Boolean(config.isCustom);
    this.config = { ...config };

    // 运行态字段
    this.authStatus = 'unknown'; // unknown | authenticated | need_login | invalid_key | not_installed
    this.status = 'idle'; // idle | running | cooldown | quota_exhausted | error | offline
    this.activeJobs = 0;
    this.currentJobIds = new Set();
    this.activeTaskInfo = null; // { jobId, title, caller, startedAt, lastAction }
    this.loginHint = null; // { command, instructions }
    this.cooldownUntil = null;
    this.lastProbeAt = null;
    this.lastError = '';
    this.warnings = [];
    this.availableModels = Array.isArray(config.models)
      ? config.models.map((m) => (typeof m === 'string' ? { id: m, label: m, isFree: this.costTier === 'free' } : m))
      : this.model
      ? [{ id: this.model, label: this.model, isFree: this.costTier === 'free' }]
      : [];
    this.quota = {
      source: 'unknown', // api_exact | local_cache | ledger_estimate | unknown
      currency: '',
      totalBalance: null,
      grantedBalance: null,
      toppedUpBalance: null,
      todayUsage: null,
      label: '待探测',
      updatedAt: null,
    };
  }

  /**
   * 探活、检查登录态、模型清单与额度
   * @param {{ verifyAuth?: boolean }} _opts
   */
  async probe(_opts = {}) {
    this.lastProbeAt = new Date().toISOString();
    return this.getSnapshot();
  }

  /**
   * 执行单个任务
   * @param {{ id: string, prompt: string, cwd: string, model?: string, timeoutSec?: number, outputFile?: string, sessionId?: string }} _job
   * @param {{ onLog?: (line: string) => void, onStatus?: () => void }} _ctx
   * @returns {Promise<{ text: string, sessionId?: string, tokensIn?: number, tokensOut?: number, estimatedCostCny?: number, modelUsed?: string }>}
   */
  async execute(_job, _ctx = {}) {
    throw new Error(`Adapter ${this.adapter} must implement execute()`);
  }

  /**
   * 取消正在运行的任务
   */
  async cancel(_jobId) {
    return false;
  }

  /**
   * 切换模型
   */
  setModel(modelId) {
    if (!modelId) return;
    this.model = modelId;
    this.config.model = modelId;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    this.config.enabled = this.enabled;
  }

  /**
   * 清理常驻进程或句柄
   */
  async shutdown() {}

  /**
   * 供 UI / MCP / CLI 使用的脱敏快照（绝对不含任何 apiKey）
   */
  getSnapshot(todayWorkerStats = null) {
    const running = this.activeJobs > 0;
    let derivedStatus = this.status;
    if (!this.enabled) derivedStatus = 'offline';
    else if (running) derivedStatus = 'running';
    else if (this.status === 'quota_exhausted') derivedStatus = 'quota_exhausted';
    else if (this.cooldownUntil && Date.now() < this.cooldownUntil) derivedStatus = 'cooldown';
    else if (this.authStatus === 'need_login' || this.authStatus === 'invalid_key' || this.authStatus === 'not_installed') {
      derivedStatus = 'offline';
    } else if (derivedStatus === 'running') {
      derivedStatus = 'idle';
    }

    return {
      id: this.id,
      name: this.name,
      adapter: this.adapter,
      enabled: this.enabled,
      isCustom: this.isCustom,
      costTier: this.costTier,
      priority: this.priority,
      maxConcurrency: this.maxConcurrency,
      capabilities: this.capabilities,
      model: this.model,
      freeModel: this.freeModel,
      availableModels: this.availableModels,
      authStatus: this.authStatus,
      status: derivedStatus,
      activeJobs: this.activeJobs,
      currentJobIds: [...this.currentJobIds],
      activeTaskInfo: this.activeTaskInfo,
      loginHint: this.loginHint,
      cooldownUntil: this.cooldownUntil,
      lastProbeAt: this.lastProbeAt,
      lastError: this.lastError,
      warnings: this.warnings,
      notes: this.notes,
      quota: this.quota,
      todayStats: todayWorkerStats || { jobs: 0, ok: 0, fail: 0, tokensIn: 0, tokensOut: 0, costCny: 0 },
    };
  }
}
