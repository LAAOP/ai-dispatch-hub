import fs from 'node:fs';
import path from 'node:path';

/**
 * 轻量级原子化持久化存储：
 * - data/state.json: 当前调度模式、预算、Worker 动态覆盖与自定义扩展 Worker、每日消耗账本
 * - data/jobs.json: 任务历史（保留最近 200 条）
 */
export class DispatchStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.jobsPath = path.join(dataDir, 'jobs.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.state = this.#loadJson(this.statePath, {
      mode: 'free_first',
      paused: false,
      dailyPaidBudgetCny: 20,
      workerOverrides: {},
      customWorkers: [],
      dailyStats: {},
    });
    this.jobs = this.#loadJson(this.jobsPath, []);
    if (!Array.isArray(this.jobs)) this.jobs = [];
  }

  #loadJson(filePath, fallback) {
    try {
      if (!fs.existsSync(filePath)) return structuredClone(fallback);
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed ?? structuredClone(fallback);
    } catch {
      return structuredClone(fallback);
    }
  }

  #atomicWrite(filePath, data) {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  saveState() {
    this.#atomicWrite(this.statePath, this.state);
  }

  saveJobs() {
    // 只保留最近 200 条任务，避免单文件膨胀
    if (this.jobs.length > 200) {
      this.jobs = this.jobs.slice(0, 200);
    }
    this.#atomicWrite(this.jobsPath, this.jobs);
  }

  todayKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  getTodayStats() {
    const key = this.todayKey();
    if (!this.state.dailyStats[key]) {
      this.state.dailyStats[key] = {
        totalJobs: 0,
        succeededJobs: 0,
        failedJobs: 0,
        estimatedPaidCny: 0,
        byWorker: {},
      };
    }
    return this.state.dailyStats[key];
  }

  /**
   * 汇总所有历史日期的累计统计（全局 + 分 Worker）
   */
  getTotalStats() {
    const agg = {
      totalJobs: 0,
      succeededJobs: 0,
      failedJobs: 0,
      estimatedPaidCny: 0,
      byWorker: {},
    };
    for (const day of Object.values(this.state.dailyStats || {})) {
      if (!day || typeof day !== 'object') continue;
      agg.totalJobs += day.totalJobs || 0;
      agg.succeededJobs += day.succeededJobs || 0;
      agg.failedJobs += day.failedJobs || 0;
      agg.estimatedPaidCny = Number((agg.estimatedPaidCny + (day.estimatedPaidCny || 0)).toFixed(6));
      for (const [wid, ws] of Object.entries(day.byWorker || {})) {
        if (!agg.byWorker[wid]) {
          agg.byWorker[wid] = { jobs: 0, ok: 0, fail: 0, tokensIn: 0, tokensOut: 0, costCny: 0 };
        }
        const t = agg.byWorker[wid];
        t.jobs += ws.jobs || 0;
        t.ok += ws.ok || 0;
        t.fail += ws.fail || 0;
        t.tokensIn += ws.tokensIn || 0;
        t.tokensOut += ws.tokensOut || 0;
        t.costCny = Number((t.costCny + (ws.costCny || 0)).toFixed(6));
      }
    }
    return agg;
  }

  recordJobCompletion({ workerId, ok, tokensIn = 0, tokensOut = 0, estimatedCostCny = 0 }) {
    const stats = this.getTodayStats();
    stats.totalJobs += 1;
    if (ok) stats.succeededJobs += 1;
    else stats.failedJobs += 1;
    stats.estimatedPaidCny = Number((stats.estimatedPaidCny + (estimatedCostCny || 0)).toFixed(6));

    if (workerId) {
      if (!stats.byWorker[workerId]) {
        stats.byWorker[workerId] = { jobs: 0, ok: 0, fail: 0, tokensIn: 0, tokensOut: 0, costCny: 0 };
      }
      const w = stats.byWorker[workerId];
      w.jobs += 1;
      if (ok) w.ok += 1;
      else w.fail += 1;
      w.tokensIn += tokensIn || 0;
      w.tokensOut += tokensOut || 0;
      w.costCny = Number((w.costCny + (estimatedCostCny || 0)).toFixed(6));
    }
    this.saveState();
  }

  upsertJob(job) {
    const idx = this.jobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) this.jobs[idx] = job;
    else this.jobs.unshift(job);
    this.saveJobs();
  }

  getJob(jobId) {
    return this.jobs.find((j) => j.id === jobId) || null;
  }

  listJobs(limit = 50) {
    return this.jobs.slice(0, limit);
  }

  setWorkerOverride(workerId, patch) {
    this.state.workerOverrides[workerId] = {
      ...(this.state.workerOverrides[workerId] || {}),
      ...patch,
    };
    this.saveState();
  }

  addCustomWorker(workerConfig) {
    const idx = this.state.customWorkers.findIndex((w) => w.id === workerConfig.id);
    if (idx >= 0) this.state.customWorkers[idx] = workerConfig;
    else this.state.customWorkers.push(workerConfig);
    this.saveState();
  }

  removeCustomWorker(workerId) {
    this.state.customWorkers = this.state.customWorkers.filter((w) => w.id !== workerId);
    delete this.state.workerOverrides[workerId];
    this.saveState();
  }
}
