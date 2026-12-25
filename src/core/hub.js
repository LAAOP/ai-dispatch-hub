import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  WorkerAuthError,
  WorkerQuotaError,
  WorkerRateLimitError,
} from '../adapters/base.js';
import { createWorkerAdapter } from '../adapters/registry.js';
import { DispatchStore } from '../storage/store.js';
import { redactSecrets } from '../utils/runtime.js';
import { computeDeliveryDiff, getGitStatusMap, runVerifyCommand } from '../utils/verify.js';
import { WorkspaceLockManager } from '../utils/workspace-lock.js';
import {
  getEffectiveCostTier,
  inferTaskType,
  ROUTING_MODES,
  selectWorker,
  VALID_MODES,
} from './policy.js';

export class DispatchHub extends EventEmitter {
  /**
   * @param {{ rootDir: string, dataDir?: string, config?: object, workers?: any[], autoProbe?: boolean }} opts
   */
  constructor(opts = {}) {
    super();
    this.rootDir = opts.rootDir || process.cwd();
    this.dataDir = opts.dataDir || path.join(this.rootDir, 'data');
    this.store = new DispatchStore(this.dataDir);
    this.lockManager = new WorkspaceLockManager();
    this.workers = new Map();
    this.queue = []; // 排队等待调度的 jobId
    this.jobWaiters = new Map(); // jobId -> Set<{ resolve }>
    this.probeTimer = null;
    this.startedAt = new Date().toISOString();

    const baseConfig = opts.config || this.#loadBaseConfig();
    this.host = process.env.DISPATCH_HUB_HOST || baseConfig.host || '127.0.0.1';
    this.port = Number.parseInt(process.env.DISPATCH_HUB_PORT || String(baseConfig.port || 47890), 10);
    this.probeIntervalSec = Number.parseInt(String(baseConfig.probeIntervalSec || 90), 10);

    // 初始化持久化模式与预算
    if (!VALID_MODES.has(this.store.state.mode)) {
      this.store.state.mode = VALID_MODES.has(baseConfig.defaultMode)
        ? baseConfig.defaultMode
        : ROUTING_MODES.FREE_FIRST;
    }
    if (!Number.isFinite(this.store.state.dailyPaidBudgetCny)) {
      this.store.state.dailyPaidBudgetCny = Number.isFinite(baseConfig.dailyPaidBudgetCny)
        ? baseConfig.dailyPaidBudgetCny
        : 20;
    }
    this.store.saveState();

    // 恢复上次重启遗留的 running/queued 任务状态
    let repaired = false;
    for (const j of this.store.jobs) {
      if (j.status === 'running' || j.status === 'queued') {
        j.status = 'failed';
        j.error = '调度中枢上次重启导致任务中断';
        j.finishedAt = new Date().toISOString();
        repaired = true;
      }
    }
    if (repaired) this.store.saveJobs();

    // 加载 Worker 实例（允许单测注入 Mock Worker）
    if (Array.isArray(opts.workers)) {
      for (const w of opts.workers) {
        this.workers.set(w.id, w);
      }
    } else {
      const mergedConfigs = [
        ...(Array.isArray(baseConfig.workers) ? baseConfig.workers : []),
        ...(Array.isArray(this.store.state.customWorkers)
          ? this.store.state.customWorkers.map((w) => ({ ...w, isCustom: true }))
          : []),
      ];
      for (const rawCfg of mergedConfigs) {
        const override = this.store.state.workerOverrides[rawCfg.id] || {};
        const finalCfg = { ...rawCfg, ...override };
        try {
          const adapter = createWorkerAdapter(finalCfg);
          this.workers.set(adapter.id, adapter);
        } catch (err) {
          console.error(`[DispatchHub] 加载 Worker ${rawCfg.id} 失败: ${err.message}`);
        }
      }
    }

    if (opts.autoProbe !== false) {
      this.startBackgroundProbe();
    }
  }

  #loadBaseConfig() {
    const defaultPath = path.join(this.rootDir, 'config', 'workers.default.json');
    const localPath = path.join(this.rootDir, 'config', 'workers.local.json');
    let cfg = { port: 47890, host: '127.0.0.1', defaultMode: 'free_first', dailyPaidBudgetCny: 20, workers: [] };
    if (fs.existsSync(defaultPath)) {
      cfg = { ...cfg, ...JSON.parse(fs.readFileSync(defaultPath, 'utf8')) };
    }
    if (fs.existsSync(localPath)) {
      const local = JSON.parse(fs.readFileSync(localPath, 'utf8'));
      cfg = { ...cfg, ...local };
    }
    return cfg;
  }

  startBackgroundProbe() {
    if (this.probeTimer) return;
    setTimeout(() => {
      this.probeAll({ verifyAuth: false }).catch(() => {});
    }, 500);
    const intervalMs = Math.max(20, this.probeIntervalSec) * 1000;
    this.probeTimer = setInterval(() => {
      this.probeAll({ verifyAuth: false }).catch(() => {});
    }, intervalMs);
    this.probeTimer.unref?.();
  }

  emitSnapshot(reason = 'state_update') {
    this.emit('event', {
      type: reason,
      timestamp: new Date().toISOString(),
      state: this.getOverview(),
    });
  }

  emitJobLog(jobId, line) {
    this.emit('event', {
      type: 'job_log',
      timestamp: new Date().toISOString(),
      jobId,
      line,
    });
  }

  get mode() {
    return this.store.state.mode;
  }

  get paused() {
    return Boolean(this.store.state.paused);
  }

  get dailyPaidBudgetCny() {
    return Number(this.store.state.dailyPaidBudgetCny ?? 20);
  }

  isBudgetExceeded() {
    const budget = this.dailyPaidBudgetCny;
    if (budget <= 0) return false;
    const today = this.store.getTodayStats();
    return (today.estimatedPaidCny || 0) >= budget;
  }

  setMode(newMode) {
    if (!VALID_MODES.has(newMode)) {
      throw new Error(`无效模式: ${newMode}（支持: ${[...VALID_MODES].join(', ')}）`);
    }
    this.store.state.mode = newMode;
    this.store.saveState();
    this.emitSnapshot('mode_changed');
    this.#tickQueue();
    return this.getOverview();
  }

  setPaused(paused) {
    this.store.state.paused = Boolean(paused);
    this.store.saveState();
    this.emitSnapshot('pause_changed');
    if (!this.paused) this.#tickQueue();
    return this.getOverview();
  }

  setDailyPaidBudget(budgetCny) {
    const val = Number(budgetCny);
    if (!Number.isFinite(val) || val < 0) throw new Error('每日预算必须为非负数字');
    this.store.state.dailyPaidBudgetCny = val;
    this.store.saveState();
    this.emitSnapshot('budget_changed');
    return this.getOverview();
  }

  getWorkerSnapshots() {
    const today = this.store.getTodayStats();
    const total = this.store.getTotalStats();
    const out = [];
    for (const worker of this.workers.values()) {
      const snap = worker.getSnapshot(today.byWorker[worker.id] || null, total.byWorker[worker.id] || null);
      snap.effectiveCostTier = getEffectiveCostTier(snap);
      snap.lockedByMode = this.mode === ROUTING_MODES.FREE_ONLY && snap.effectiveCostTier === 'paid';
      out.push(snap);
    }
    return out;
  }

  getOverview() {
    const today = this.store.getTodayStats();
    const total = this.store.getTotalStats();
    return {
      hub: {
        startedAt: this.startedAt,
        host: this.host,
        port: this.port,
        mode: this.mode,
        paused: this.paused,
        dailyPaidBudgetCny: this.dailyPaidBudgetCny,
        budgetExceeded: this.isBudgetExceeded(),
        queueLength: this.queue.length,
        activeLocks: this.lockManager.snapshot(),
      },
      todayStats: today,
      totalStats: total,
      workers: this.getWorkerSnapshots(),
      jobs: this.store.listJobs(60),
    };
  }

  async probeWorker(workerId, { verifyAuth = false } = {}) {
    const w = this.workers.get(workerId);
    if (!w) throw new Error(`未找到 Worker: ${workerId}`);
    await w.probe({ verifyAuth });
    this.emitSnapshot('worker_probed');
    this.#tickQueue();
    return w.getSnapshot(
      this.store.getTodayStats().byWorker[w.id] || null,
      this.store.getTotalStats().byWorker[w.id] || null
    );
  }

  async reconnectWorker(workerId) {
    const w = this.workers.get(workerId);
    if (!w) throw new Error(`未找到 Worker: ${workerId}`);
    this.emitSnapshot('worker_reconnecting');
    await w.reconnect();
    this.emitSnapshot('worker_reconnected');
    this.#tickQueue();
    return w.getSnapshot(
      this.store.getTodayStats().byWorker[w.id] || null,
      this.store.getTotalStats().byWorker[w.id] || null
    );
  }

  async probeAll({ verifyAuth = false } = {}) {
    const tasks = [...this.workers.values()]
      .filter((w) => w.enabled)
      .map((w) => w.probe({ verifyAuth }).catch(() => {}));
    await Promise.allSettled(tasks);
    this.emitSnapshot('workers_probed');
    this.#tickQueue();
    return this.getWorkerSnapshots();
  }

  /**
   * 仅由用户在 Web 界面主动点击触发：打开本地登录终端窗口辅助重新登录
   */
  openWorkerLoginTerminal(workerId) {
    const w = this.workers.get(workerId);
    if (!w) throw new Error(`未找到 Worker: ${workerId}`);
    if (!w.loginHint?.command) {
      throw new Error(`${w.name} 暂不支持一键终端登录，请检查对应环境变量或配置`);
    }
    if (process.platform !== 'win32') {
      return { ok: true, launched: false, command: w.loginHint.command };
    }
    const child = spawn(
      'cmd.exe',
      ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-NoProfile', '-Command', w.loginHint.command],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();
    return { ok: true, launched: true, command: w.loginHint.command };
  }

  updateWorkerConfig(workerId, patch = {}) {
    const w = this.workers.get(workerId);
    if (!w) throw new Error(`未找到 Worker: ${workerId}`);

    const persistPatch = {};
    if (typeof patch.enabled === 'boolean') {
      w.setEnabled(patch.enabled);
      persistPatch.enabled = patch.enabled;
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      w.setModel(patch.model.trim());
      persistPatch.model = patch.model.trim();
    }
    if (typeof patch.costTier === 'string' && ['free', 'granted', 'paid'].includes(patch.costTier)) {
      w.costTier = patch.costTier;
      w.config.costTier = patch.costTier;
      persistPatch.costTier = patch.costTier;
    }
    if (Number.isFinite(Number(patch.priority))) {
      w.priority = Number(patch.priority);
      persistPatch.priority = w.priority;
    }
    if (patch.clearCooldown) {
      w.cooldownUntil = null;
      if (w.status === 'cooldown' || w.status === 'quota_exhausted' || w.status === 'error') {
        w.status = 'idle';
        w.lastError = '';
      }
      if (w.authStatus === 'need_login') {
        w.authStatus = 'unknown';
      }
    }

    if (Object.keys(persistPatch).length > 0) {
      this.store.setWorkerOverride(workerId, persistPatch);
    }
    this.emitSnapshot('worker_updated');
    this.#tickQueue();
    return w.getSnapshot(this.store.getTodayStats().byWorker[w.id] || null);
  }

  async addCustomWorker(workerConfig) {
    const id = String(workerConfig.id || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-');
    if (!id) throw new Error('Worker ID 不能为空');
    if (this.workers.has(id)) throw new Error(`Worker ID 已存在: ${id}`);

    const fullConfig = {
      id,
      name: workerConfig.name || id,
      adapter: workerConfig.adapter || 'openai-api',
      enabled: workerConfig.enabled !== false,
      costTier: ['free', 'granted', 'paid'].includes(workerConfig.costTier) ? workerConfig.costTier : 'paid',
      priority: Number.isFinite(Number(workerConfig.priority)) ? Number(workerConfig.priority) : 55,
      maxConcurrency: Math.max(1, Number.parseInt(workerConfig.maxConcurrency, 10) || 2),
      capabilities:
        Array.isArray(workerConfig.capabilities) && workerConfig.capabilities.length
          ? workerConfig.capabilities
          : ['text', 'doc', 'translate', 'analyze'],
      model: workerConfig.model || '',
      models: Array.isArray(workerConfig.models) ? workerConfig.models : workerConfig.model ? [workerConfig.model] : [],
      baseUrl: workerConfig.baseUrl || '',
      apiKeyEnv: workerConfig.apiKeyEnv || '',
      apiKey: workerConfig.apiKey || '',
      balanceUrl: workerConfig.balanceUrl || '',
      notes: workerConfig.notes || '自定义扩展 AI 工具',
      isCustom: true,
    };

    const adapter = createWorkerAdapter(fullConfig);
    this.workers.set(id, adapter);
    this.store.addCustomWorker(fullConfig);
    await adapter.probe({ verifyAuth: false }).catch(() => {});
    this.emitSnapshot('worker_added');
    this.#tickQueue();
    return adapter.getSnapshot();
  }

  async removeCustomWorker(workerId) {
    const w = this.workers.get(workerId);
    if (!w) throw new Error(`未找到 Worker: ${workerId}`);
    if (!w.isCustom) throw new Error('内置 Worker 不允许删除，可改为禁用');
    await w.shutdown();
    this.workers.delete(workerId);
    this.store.removeCustomWorker(workerId);
    this.emitSnapshot('worker_removed');
    return { removed: workerId };
  }

  /**
   * 提交单个派活任务
   */
  submitTask(input = {}) {
    const prompt = String(input.prompt || '').trim();
    if (!prompt) throw new Error('任务描述 prompt 不能为空');

    const requestedMode = VALID_MODES.has(input.mode) ? input.mode : this.mode;
    const taskType = inferTaskType(prompt, input.taskType || 'auto');
    const cwd = input.cwd ? path.resolve(input.cwd) : this.rootDir;
    const jobId = `job-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;

    const job = {
      id: jobId,
      batchId: input.batchId ? String(input.batchId) : '',
      parentJobId: input.parentJobId ? String(input.parentJobId) : '',
      sessionId: input.sessionId ? String(input.sessionId) : '',
      title: String(input.title || prompt.replace(/\s+/g, ' ').slice(0, 64)),
      prompt,
      systemPrompt: input.systemPrompt ? String(input.systemPrompt) : '',
      cwd,
      taskType,
      mode: requestedMode,
      targetWorker: input.targetWorker ? String(input.targetWorker) : '',
      model: input.model ? String(input.model) : '',
      verifyCmd: input.verifyCmd ? String(input.verifyCmd) : '',
      maxRepairs: Math.max(0, Math.min(5, Number.parseInt(String(input.maxRepairs ?? 2), 10) || 0)),
      allowedPrefixes: Array.isArray(input.allowedPrefixes) ? input.allowedPrefixes : [],
      timeoutSec: Math.max(15, Number.parseInt(String(input.timeoutSec ?? 600), 10) || 600),
      outputFile: input.outputFile ? String(input.outputFile) : '',
      caller: String(input.caller || 'unknown'),
      allowPaidOverride: Boolean(input.allowPaidOverride),
      requiresWriteLock: input.requiresWriteLock ?? taskType === 'code',
      status: 'queued',
      assignedWorker: '',
      assignedWorkerName: '',
      modelUsed: '',
      attempts: [],
      repairs: 0,
      verifyResult: null,
      changedFiles: [],
      outOfScopeFiles: [],
      deliveryReceipt: null,
      resultText: '',
      error: '',
      logs: [],
      tokensIn: 0,
      tokensOut: 0,
      estimatedCostCny: 0,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };

    const check = selectWorker(this.getWorkerSnapshots(), {
      mode: job.mode,
      taskType: job.taskType,
      targetWorker: job.targetWorker,
      allowPaidOverride: job.allowPaidOverride,
      budgetExceeded: this.isBudgetExceeded(),
    });

    if (!check.selected && !check.hasBusyCandidate) {
      const reasonSummary = check.reasons.map((r) => `${r.name}: ${r.reason}`).join('；');
      job.status = 'failed';
      job.error = `当前模式下无可用 Worker (${job.mode}) — ${reasonSummary}`;
      job.finishedAt = new Date().toISOString();
      job.deliveryReceipt = this.#buildDeliveryReceipt(job);
      this.store.upsertJob(job);
      this.emitSnapshot('job_updated');
      return job;
    }

    this.store.upsertJob(job);
    this.queue.push(job.id);
    this.emitSnapshot('job_queued');
    this.#tickQueue();
    return this.store.getJob(job.id);
  }

  /**
   * 批量并发拆单派活（主 AI 一次打包多个独立子任务，由中枢按模式与写锁并发调度）
   */
  submitBatch({ tasks = [], caller = 'mcp-client', mode, cwd } = {}) {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new Error('tasks 必须是非空任务数组');
    }
    if (tasks.length > 20) {
      throw new Error('单批最多提交 20 个子任务');
    }
    const batchId = `batch-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const jobs = tasks.map((t, idx) =>
      this.submitTask({
        ...t,
        title: t.title || `[${idx + 1}/${tasks.length}] ${String(t.prompt || '').replace(/\s+/g, ' ').slice(0, 50)}`,
        cwd: t.cwd || cwd || this.rootDir,
        mode: t.mode || mode,
        caller: t.caller || caller,
        batchId,
      })
    );
    return { batchId, jobs };
  }

  getBatch(batchId) {
    const jobs = this.store.jobs.filter((j) => j.batchId === batchId);
    const total = jobs.length;
    const succeeded = jobs.filter((j) => j.status === 'succeeded').length;
    const failed = jobs.filter((j) => j.status === 'failed').length;
    const cancelled = jobs.filter((j) => j.status === 'cancelled').length;
    const pending = total - succeeded - failed - cancelled;
    return {
      batchId,
      done: total > 0 && pending === 0,
      summary: { total, succeeded, failed, cancelled, pending },
      jobs: jobs.map((j) => ({
        id: j.id,
        title: j.title,
        status: j.status,
        assignedWorker: j.assignedWorker,
        deliveryReceipt: j.deliveryReceipt || this.#buildDeliveryReceipt(j),
      })),
    };
  }

  async waitForBatch(batchId, timeoutMs = 900_000) {
    const jobs = this.store.jobs.filter((j) => j.batchId === batchId);
    await Promise.all(jobs.map((j) => this.waitForJob(j.id, timeoutMs).catch(() => null)));
    return this.getBatch(batchId);
  }

  /**
   * 同会话追单 / 精准返修：复用原任务的 Worker、sessionId、cwd 与白名单
   */
  followupJob(parentJobId, input = {}) {
    const parent = this.store.getJob(parentJobId);
    if (!parent) throw new Error(`未找到原任务: ${parentJobId}`);
    if (!parent.assignedWorker) throw new Error(`原任务 ${parentJobId} 尚未分配给任何 Worker，无法追单`);

    const prompt = String(input.prompt || '').trim();
    if (!prompt) throw new Error('追单指令 prompt 不能为空');

    return this.submitTask({
      title: input.title || `追单返修 → ${parent.title.slice(0, 42)}`,
      prompt,
      cwd: input.cwd || parent.cwd,
      taskType: parent.taskType,
      mode: input.mode || parent.mode,
      targetWorker: parent.assignedWorker,
      model: input.model || parent.modelUsed || parent.model,
      verifyCmd: input.verifyCmd !== undefined ? input.verifyCmd : parent.verifyCmd,
      maxRepairs: input.maxRepairs !== undefined ? input.maxRepairs : parent.maxRepairs,
      allowedPrefixes: input.allowedPrefixes || parent.allowedPrefixes,
      outputFile: input.outputFile || parent.outputFile,
      timeoutSec: input.timeoutSec || parent.timeoutSec,
      caller: input.caller || parent.caller,
      parentJobId: parent.id,
      sessionId: parent.sessionId || '',
      allowPaidOverride: input.allowPaidOverride ?? parent.allowPaidOverride,
    });
  }

  getJob(jobId) {
    return this.store.getJob(jobId);
  }

  waitForJob(jobId, timeoutMs = 600_000) {
    const existing = this.store.getJob(jobId);
    if (!existing) return Promise.reject(new Error(`未找到任务: ${jobId}`));
    if (['succeeded', 'failed', 'cancelled'].includes(existing.status)) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.jobWaiters.get(jobId)?.delete(entry);
        reject(new Error(`等待任务 ${jobId} 结果超时`));
      }, timeoutMs);
      const entry = {
        resolve: (job) => {
          clearTimeout(timer);
          resolve(job);
        },
      };
      if (!this.jobWaiters.has(jobId)) this.jobWaiters.set(jobId, new Set());
      this.jobWaiters.get(jobId).add(entry);
    });
  }

  #notifyWaiters(job) {
    const set = this.jobWaiters.get(job.id);
    if (!set) return;
    for (const entry of set) {
      entry.resolve(job);
    }
    this.jobWaiters.delete(job.id);
  }

  async cancelJob(jobId) {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error(`未找到任务: ${jobId}`);

    if (job.status === 'queued') {
      this.queue = this.queue.filter((id) => id !== jobId);
      job.status = 'cancelled';
      job.error = '任务在排队阶段被取消';
      job.finishedAt = new Date().toISOString();
      job.deliveryReceipt = this.#buildDeliveryReceipt(job);
      this.store.upsertJob(job);
      this.#notifyWaiters(job);
      this.emitSnapshot('job_cancelled');
      return job;
    }

    if (job.status === 'running' && job.assignedWorker) {
      // 关键修复：必须先标记为 cancelled 再中止子进程，防止 catch 块竞态把手动取消误计入失败率
      job.status = 'cancelled';
      job.error = '任务在执行中被手动中止';
      job.finishedAt = new Date().toISOString();
      const worker = this.workers.get(job.assignedWorker);
      await worker?.cancel(jobId);
      if (worker && worker.activeTaskInfo?.jobId === jobId) {
        worker.activeTaskInfo = null;
      }
      this.lockManager.release(job.cwd, jobId);
      job.deliveryReceipt = this.#buildDeliveryReceipt(job);
      this.#appendJobLog(job, '[HUB] 任务已收到取消指令并终止');
      this.store.upsertJob(job);
      this.#notifyWaiters(job);
      this.emitSnapshot('job_cancelled');
      this.#tickQueue();
      return job;
    }

    return job;
  }

  #appendJobLog(job, rawLine, worker = null) {
    const clean = redactSecrets(String(rawLine || '')).slice(0, 1200);
    if (!clean) return;
    const entry = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${clean}`;
    job.logs.push(entry);
    if (job.logs.length > 200) job.logs = job.logs.slice(-200);
    if (worker && worker.activeTaskInfo?.jobId === job.id) {
      const firstLine = clean.split(/\r?\n/)[0].slice(0, 110);
      if (firstLine) worker.activeTaskInfo.lastAction = firstLine;
    }
    this.emitJobLog(job.id, entry);
  }

  #buildDeliveryReceipt(job, diffInfo = null) {
    const startedMs = job.startedAt ? Date.parse(job.startedAt) : Date.parse(job.createdAt);
    const finishedMs = job.finishedAt ? Date.parse(job.finishedAt) : Date.now();
    const durationSec = Math.max(0, Number(((finishedMs - startedMs) / 1000).toFixed(1)));
    const changedFiles = diffInfo ? diffInfo.changedFiles : job.changedFiles || [];
    const outOfScopeFiles = diffInfo ? diffInfo.outOfScopeFiles : job.outOfScopeFiles || [];

    return {
      jobId: job.id,
      batchId: job.batchId || undefined,
      parentJobId: job.parentJobId || undefined,
      ok: job.status === 'succeeded',
      status: job.status,
      caller: job.caller,
      workerId: job.assignedWorker || '',
      workerName: job.assignedWorkerName || '',
      modelUsed: job.modelUsed || job.model || '',
      sessionId: job.sessionId || '',
      canFollowup: Boolean(job.assignedWorker && ['succeeded', 'failed'].includes(job.status)),
      durationSec,
      repairs: job.repairs || 0,
      tokensIn: job.tokensIn || 0,
      tokensOut: job.tokensOut || 0,
      estimatedCostCny: job.estimatedCostCny || 0,
      changedFiles,
      totalAdditions: diffInfo ? diffInfo.totalAdditions : changedFiles.reduce((s, f) => s + (f.additions || 0), 0),
      totalDeletions: diffInfo ? diffInfo.totalDeletions : changedFiles.reduce((s, f) => s + (f.deletions || 0), 0),
      outOfScopeFiles,
      verify: job.verifyResult
        ? {
            skipped: Boolean(job.verifyResult.skipped),
            ok: Boolean(job.verifyResult.ok),
            exitCode: job.verifyResult.exitCode,
            outputSummary: String(job.verifyResult.output || '').slice(0, 600),
          }
        : null,
      outputFile: job.outputFile || '',
      error: job.error || '',
      summaryText: String(job.resultText || '').slice(0, 1400),
    };
  }

  #tickQueue() {
    if (this.paused || this.queue.length === 0) return;

    const remaining = [];
    for (const jobId of this.queue) {
      const job = this.store.getJob(jobId);
      if (!job || job.status !== 'queued') continue;

      const excluded = job.attempts.map((a) => a.workerId);
      const decision = selectWorker(this.getWorkerSnapshots(), {
        mode: job.mode,
        taskType: job.taskType,
        targetWorker: job.targetWorker,
        allowPaidOverride: job.allowPaidOverride,
        budgetExceeded: this.isBudgetExceeded(),
        excludeWorkerIds: excluded,
      });

      if (!decision.selected) {
        if (decision.hasBusyCandidate) {
          remaining.push(jobId);
        } else {
          const reasonSummary = decision.reasons.map((r) => `${r.name}: ${r.reason}`).join('；');
          job.status = 'failed';
          job.error = `无可用 Worker 接管此任务 (${job.mode}) — ${reasonSummary}`;
          job.finishedAt = new Date().toISOString();
          job.deliveryReceipt = this.#buildDeliveryReceipt(job);
          this.store.upsertJob(job);
          this.#notifyWaiters(job);
          this.emitSnapshot('job_failed');
        }
        continue;
      }

      const worker = this.workers.get(decision.selected.id);
      const needsLock = Boolean(job.requiresWriteLock && worker.adapter !== 'openai-api');
      if (needsLock && !this.lockManager.acquire(job.cwd, { jobId: job.id, workerId: worker.id })) {
        remaining.push(jobId);
        continue;
      }

      this.#runJobOnWorker(job, worker, needsLock).catch(() => {});
    }

    this.queue = remaining;
  }

  async #runJobOnWorker(job, worker, holdsLock) {
    job.status = 'running';
    job.assignedWorker = worker.id;
    job.assignedWorkerName = worker.name;
    if (!job.startedAt) job.startedAt = new Date().toISOString();

    worker.activeTaskInfo = {
      jobId: job.id,
      title: job.title,
      caller: job.caller,
      startedAt: job.startedAt,
      lastAction: '初始化执行环境...',
    };

    this.#appendJobLog(
      job,
      `[HUB] ${job.caller} → ${worker.name} (mode=${job.mode}, tier=${getEffectiveCostTier(worker.getSnapshot())}, model=${job.model || worker.model || 'default'}${job.sessionId ? `, reuseSession=${job.sessionId}` : ''})`,
      worker
    );
    this.store.upsertJob(job);
    this.emitSnapshot('job_started');

    const beforeStatusMap = getGitStatusMap(job.cwd);

    try {
      const execResult = await worker.execute(job, {
        onLog: (line) => this.#appendJobLog(job, line, worker),
        onStatus: () => this.emitSnapshot('worker_status'),
      });

      if (job.status === 'cancelled') return;

      job.resultText = execResult.text || '';
      job.modelUsed = execResult.modelUsed || job.model || worker.model || '';
      if (execResult.sessionId) job.sessionId = execResult.sessionId;
      job.tokensIn += execResult.tokensIn || 0;
      job.tokensOut += execResult.tokensOut || 0;
      job.estimatedCostCny = Number((job.estimatedCostCny + (execResult.estimatedCostCny || 0)).toFixed(6));

      // 自动验收 + 同会话返修闭环
      let verify = runVerifyCommand(job.verifyCmd, job.cwd);
      job.verifyResult = verify;

      while (!verify.ok && job.repairs < job.maxRepairs && job.status === 'running') {
        job.repairs += 1;
        this.#appendJobLog(
          job,
          `[VERIFY] 验收未通过 (exit=${verify.exitCode})，发起第 ${job.repairs}/${job.maxRepairs} 轮自动返修...`,
          worker
        );
        const repairPrompt = `刚才的任务未通过自动验收命令（${job.verifyCmd}），请根据以下报错精确修复，不要改动无关文件：\n\n${verify.output.slice(0, 4000)}`;
        const repairRes = await worker.execute(
          { ...job, prompt: repairPrompt, sessionId: job.sessionId },
          {
            onLog: (line) => this.#appendJobLog(job, line, worker),
            onStatus: () => this.emitSnapshot('worker_status'),
          }
        );
        if (repairRes.sessionId) job.sessionId = repairRes.sessionId;
        if (repairRes.text) job.resultText = repairRes.text;
        job.tokensIn += repairRes.tokensIn || 0;
        job.tokensOut += repairRes.tokensOut || 0;
        job.estimatedCostCny = Number((job.estimatedCostCny + (repairRes.estimatedCostCny || 0)).toFixed(6));
        verify = runVerifyCommand(job.verifyCmd, job.cwd);
        job.verifyResult = verify;
      }

      // 计算结构化 Git Diff 回执
      const diffInfo = computeDeliveryDiff(job.cwd, beforeStatusMap, {
        allowedPrefixes: job.allowedPrefixes,
        outputFile: job.outputFile,
      });
      job.changedFiles = diffInfo.changedFiles;
      job.outOfScopeFiles = diffInfo.outOfScopeFiles;
      if (job.outOfScopeFiles.length > 0) {
        this.#appendJobLog(job, `[SCOPE WARN] 检测到白名单外改动: ${job.outOfScopeFiles.join(', ')}`, worker);
      }

      if (!verify.ok) {
        job.status = 'failed';
        job.error = `自动验收失败 (已返修 ${job.repairs} 轮): ${verify.output.slice(0, 500)}`;
        this.#appendJobLog(job, `[VERIFY FAIL] ${job.error}`, worker);
      } else {
        job.status = 'succeeded';
        job.error = '';
        this.#appendJobLog(
          job,
          `[HUB] 交付完成 | 改动文件=${diffInfo.changedFiles.length} (+${diffInfo.totalAdditions}/-${diffInfo.totalDeletions}) | 返修=${job.repairs}`,
          worker
        );
      }

      job.attempts.push({ workerId: worker.id, ok: job.status === 'succeeded', at: new Date().toISOString() });
      job.finishedAt = new Date().toISOString();
      job.deliveryReceipt = this.#buildDeliveryReceipt(job, diffInfo);
      this.store.upsertJob(job);
      this.store.recordJobCompletion({
        workerId: worker.id,
        ok: job.status === 'succeeded',
        tokensIn: job.tokensIn,
        tokensOut: job.tokensOut,
        estimatedCostCny: job.estimatedCostCny,
      });
      this.#notifyWaiters(job);
      this.emitSnapshot('job_finished');
    } catch (err) {
      if (job.status === 'cancelled') return;

      const msg = redactSecrets(err?.message || String(err));
      job.attempts.push({ workerId: worker.id, ok: false, error: msg, at: new Date().toISOString() });
      this.#appendJobLog(job, `[ERROR/${worker.id}] ${msg}`, worker);

      const isFailoverable =
        err instanceof WorkerAuthError ||
        err instanceof WorkerQuotaError ||
        err instanceof WorkerRateLimitError;

      if (isFailoverable && !job.targetWorker) {
        const excluded = job.attempts.map((a) => a.workerId);
        const nextDecision = selectWorker(this.getWorkerSnapshots(), {
          mode: job.mode,
          taskType: job.taskType,
          allowPaidOverride: job.allowPaidOverride,
          budgetExceeded: this.isBudgetExceeded(),
          excludeWorkerIds: excluded,
        });

        if (nextDecision.selected || nextDecision.hasBusyCandidate) {
          this.#appendJobLog(job, `[FAILOVER] ${worker.name} 不可用，自动故障转移 (mode=${job.mode})...`);
          job.status = 'queued';
          job.assignedWorker = '';
          job.assignedWorkerName = '';
          this.store.upsertJob(job);
          this.queue.unshift(job.id);
          this.emitSnapshot('job_failover');
          return;
        }
      }

      job.status = 'failed';
      job.error = msg;
      job.finishedAt = new Date().toISOString();
      job.deliveryReceipt = this.#buildDeliveryReceipt(job);
      this.store.upsertJob(job);
      this.store.recordJobCompletion({ workerId: worker.id, ok: false });
      this.#notifyWaiters(job);
      this.emitSnapshot('job_failed');
    } finally {
      if (worker.activeTaskInfo?.jobId === job.id) {
        worker.activeTaskInfo = null;
      }
      if (holdsLock) this.lockManager.release(job.cwd, job.id);
      this.emitSnapshot('worker_status');
      setImmediate(() => this.#tickQueue());
    }
  }

  async shutdown() {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
    const tasks = [...this.workers.values()].map((w) => w.shutdown().catch(() => {}));
    await Promise.allSettled(tasks);
  }
}
