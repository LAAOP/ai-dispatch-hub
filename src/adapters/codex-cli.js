import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  BaseWorkerAdapter,
  WorkerAuthError,
  WorkerQuotaError,
  WorkerRateLimitError,
} from './base.js';
import { buildChildEnv, locateCodexCmd, redactSecrets } from '../utils/runtime.js';

/**
 * Codex CLI 扩展 Worker 适配器（可选启用）：
 * 展示如何把其他 CLI Agent（Codex / Claude Code / Gemini CLI 等）快速接入调度中枢
 */
export class CodexCliAdapter extends BaseWorkerAdapter {
  constructor(config) {
    super(config);
    this.runningProcs = new Map();
    this.quota = {
      source: 'ledger_estimate',
      currency: '',
      totalBalance: null,
      grantedBalance: null,
      toppedUpBalance: null,
      todayUsage: null,
      label: 'Codex 订阅 / API 额度',
      updatedAt: null,
    };
  }

  async probe() {
    this.lastProbeAt = new Date().toISOString();
    const codexCmd = locateCodexCmd();
    if (!codexCmd) {
      this.authStatus = 'not_installed';
      this.status = 'offline';
      this.lastError = '未检测到 codex.cmd';
      return this.getSnapshot();
    }
    this.authStatus = 'authenticated';
    if (this.activeJobs === 0) this.status = 'idle';
    this.lastError = '';
    this.quota = { ...this.quota, updatedAt: new Date().toISOString() };
    return this.getSnapshot();
  }

  async execute(job, ctx = {}) {
    const codexCmd = locateCodexCmd();
    if (!codexCmd) {
      this.authStatus = 'not_installed';
      throw new Error('未检测到 codex.cmd');
    }

    const cwd = job.cwd ? path.resolve(job.cwd) : process.cwd();
    const timeoutMs = Math.max(30, job.timeoutSec || 600) * 1000;
    const args = ['exec', '--full-auto', '--skip-git-repo-check', '-'];
    if (job.model && job.model !== 'default') {
      args.splice(1, 0, '-m', job.model);
    }

    this.activeJobs += 1;
    this.currentJobIds.add(job.id);
    this.status = 'running';
    ctx.onStatus?.();
    ctx.onLog?.(`[Codex CLI] 启动任务 (cwd=${cwd})`);

    const child = spawn('cmd.exe', ['/c', codexCmd, ...args], {
      cwd,
      env: buildChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.runningProcs.set(job.id, child);

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.runningProcs.delete(job.id);
        this.activeJobs = Math.max(0, this.activeJobs - 1);
        this.currentJobIds.delete(job.id);
        if (this.activeJobs === 0 && this.status === 'running') this.status = 'idle';
        ctx.onStatus?.();
        if (err) reject(err);
        else resolve(val);
      };

      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish(new Error(`Codex CLI 任务超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);

      child.stdout.on('data', (d) => {
        const s = redactSecrets(d.toString('utf8'));
        stdout += s;
        if (s.trim()) ctx.onLog?.(s);
      });
      child.stderr.on('data', (d) => {
        const s = redactSecrets(d.toString('utf8'));
        stderr += s;
        if (s.trim()) ctx.onLog?.(`[stderr] ${s.slice(0, 300)}`);
      });
      child.on('error', (err) => finish(err));
      child.on('close', (code) => {
        const combined = `${stdout}\n${stderr}`.trim();
        if (code !== 0) {
          if (/401|unauthorized|login/i.test(combined)) {
            this.authStatus = 'need_login';
            return finish(new WorkerAuthError('Codex CLI 未登录或令牌失效'));
          }
          if (/insufficient_quota|quota/i.test(combined)) {
            this.status = 'quota_exhausted';
            return finish(new WorkerQuotaError('Codex 额度已耗尽'));
          }
          if (/429|rate.?limit/i.test(combined)) {
            this.cooldownUntil = Date.now() + 60_000;
            this.status = 'cooldown';
            return finish(new WorkerRateLimitError('Codex 触发限流 (429)', 60));
          }
          return finish(new Error(`Codex CLI 退出码 ${code}: ${combined.slice(0, 300)}`));
        }
        finish(null, {
          text: stdout.trim(),
          modelUsed: job.model || this.model || 'default',
          estimatedCostCny: 0,
        });
      });

      child.stdin.write(job.prompt, 'utf8');
      child.stdin.end();
    });
  }

  async cancel(jobId) {
    const child = this.runningProcs.get(jobId);
    if (!child) return false;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    this.runningProcs.delete(jobId);
    return true;
  }

  async shutdown() {
    for (const [, child] of this.runningProcs) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.runningProcs.clear();
  }
}
