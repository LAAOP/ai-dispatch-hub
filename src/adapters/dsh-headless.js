import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  BaseWorkerAdapter,
  WorkerAuthError,
  WorkerQuotaError,
  WorkerRateLimitError,
} from './base.js';
import {
  buildChildEnv,
  fetchDeepSeekBalance,
  locateDshCmd,
  readDshLocalUsage,
  readEnvVar,
  redactSecrets,
} from '../utils/runtime.js';

/**
 * DSH (DeepSeek Harness) 无头执行器适配器：
 * - 通过 dsh.cmd --profile headless --permission-mode workspace-write --approval-policy never - 执行
 * - 使用 stdin 传入任务提示词，规避 Windows 命令行引号转义与长度上限
 * - 支持多进程并发、支持主动取消、支持读取官方 DeepSeek 余额（区分赠送与充值余额）
 */
export class DshHeadlessAdapter extends BaseWorkerAdapter {
  constructor(config) {
    super(config);
    this.runningProcs = new Map();
    this.apiKeyEnv = config.apiKeyEnv || 'DEEPSEEK_API_KEY';
    this.balanceUrl = config.balanceUrl || 'https://api.deepseek.com/user/balance';
    this.availableModels = [
      { id: 'deepseek-chat', label: 'deepseek-chat (DSH 默认)', isFree: false },
      { id: 'deepseek-reasoner', label: 'deepseek-reasoner', isFree: false },
    ];
  }

  #getApiKey() {
    return this.config.apiKey || readEnvVar(this.apiKeyEnv);
  }

  async probe({ verifyAuth = false } = {}) {
    this.lastProbeAt = new Date().toISOString();
    this.warnings = [];

    const dshBin = locateDshCmd();
    if (!dshBin) {
      this.authStatus = 'not_installed';
      this.status = 'offline';
      this.lastError = '未找到 DSH CLI (dsh.cmd)';
      return this.getSnapshot();
    }

    const apiKey = this.#getApiKey();
    const localUsage = readDshLocalUsage();

    if (!apiKey) {
      this.authStatus = 'need_login';
      this.status = 'offline';
      this.lastError = `未检测到环境变量 ${this.apiKeyEnv}`;
      return this.getSnapshot();
    }

    // 调用 DeepSeek 官方余额 API：一次同时验证 Key 有效性 + 精确拆分赠送余额与充值余额
    const bal = await fetchDeepSeekBalance({ apiKey, balanceUrl: this.balanceUrl });
    if (bal.ok) {
      this.authStatus = 'authenticated';
      this.lastError = '';
      const hasBalance = bal.isAvailable && bal.totalBalance > 0;
      if (!hasBalance) {
        this.status = 'quota_exhausted';
        this.lastError = 'DeepSeek 账户余额为 0，请充值';
      } else if (this.activeJobs === 0) {
        this.status = 'idle';
      }

      this.quota = {
        source: 'api_exact',
        currency: bal.currency,
        totalBalance: bal.totalBalance,
        grantedBalance: bal.grantedBalance,
        toppedUpBalance: bal.toppedUpBalance,
        todayUsage: localUsage?.todayUsage ?? null,
        label: `总余额 ¥${bal.totalBalance.toFixed(2)} (赠 ¥${bal.grantedBalance.toFixed(2)} / 充 ¥${bal.toppedUpBalance.toFixed(2)})`,
        updatedAt: new Date().toISOString(),
      };
    } else if (bal.authFailed) {
      this.authStatus = 'invalid_key';
      this.status = 'offline';
      this.lastError = `DeepSeek API Key 鉴权失败 (${bal.error})`;
    } else {
      // 余额接口暂时网络超时但 Key 存在：回退本地缓存
      this.authStatus = 'authenticated';
      if (this.activeJobs === 0) this.status = 'idle';
      this.warnings.push(`余额接口暂不可达 (${bal.error})，显示本地缓存`);
      this.quota = {
        source: localUsage ? 'local_cache' : 'unknown',
        currency: 'CNY',
        totalBalance: localUsage?.lastBalance ?? null,
        grantedBalance: null,
        toppedUpBalance: localUsage?.lastBalance ?? null,
        todayUsage: localUsage?.todayUsage ?? null,
        label:
          localUsage?.lastBalance != null
            ? `缓存余额 ¥${localUsage.lastBalance.toFixed(2)} (今日 ¥${(localUsage.todayUsage || 0).toFixed(2)})`
            : 'Key 已配置（余额暂未拉取）',
        updatedAt: new Date().toISOString(),
      };
    }

    if (verifyAuth && this.authStatus === 'authenticated' && this.activeJobs === 0) {
      try {
        await this.execute(
          { id: `probe-${Date.now()}`, prompt: 'Reply with ONLY OK', cwd: process.cwd(), timeoutSec: 45 },
          {}
        );
      } catch (err) {
        this.lastError = redactSecrets(err.message);
      }
    }

    return this.getSnapshot();
  }

  async execute(job, ctx = {}) {
    const dshBin = locateDshCmd();
    if (!dshBin) {
      this.authStatus = 'not_installed';
      throw new Error('未找到 DSH CLI (dsh.cmd)');
    }

    const cwd = job.cwd ? path.resolve(job.cwd) : process.cwd();
    const timeoutMs = Math.max(30, job.timeoutSec || 600) * 1000;
    const args = ['--profile', 'headless', '--permission-mode', 'workspace-write', '--approval-policy', 'never'];
    if (job.sessionId) args.push('--session-id', job.sessionId);
    args.push('-'); // stdin 输入提示词

    this.activeJobs += 1;
    this.currentJobIds.add(job.id);
    this.status = 'running';
    ctx.onStatus?.();
    ctx.onLog?.(`[DSH] 启动无头任务 (cwd=${cwd})`);

    const isCmd = dshBin.toLowerCase().endsWith('.cmd') || dshBin === 'dsh';
    const child = spawn(isCmd ? 'cmd.exe' : dshBin, isCmd ? ['/c', dshBin, ...args] : args, {
      cwd,
      env: buildChildEnv(this.config.apiKey ? { [this.apiKeyEnv]: this.config.apiKey } : {}),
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
        finish(new Error(`DSH 任务超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        const str = redactSecrets(chunk.toString('utf8'));
        stdout += str;
        if (str.trim()) ctx.onLog?.(str);
      });

      child.stderr.on('data', (chunk) => {
        const str = redactSecrets(chunk.toString('utf8'));
        stderr += str;
        if (str.trim()) ctx.onLog?.(`[stderr] ${str.slice(0, 400)}`);
      });

      child.on('error', (err) => {
        finish(new Error(`DSH 进程启动失败: ${err.message}`));
      });

      child.on('close', (code) => {
        const combined = `${stdout}\n${stderr}`.trim();
        if (code !== 0) {
          if (/401|invalid.?api.?key|unauthorized/i.test(combined)) {
            this.authStatus = 'invalid_key';
            this.status = 'offline';
            this.lastError = 'DSH 鉴权失败，请检查 DEEPSEEK_API_KEY';
            return finish(new WorkerAuthError(this.lastError));
          }
          if (/402|insufficient.?balance|quota/i.test(combined)) {
            this.status = 'quota_exhausted';
            this.lastError = 'DSH / DeepSeek 余额不足';
            return finish(new WorkerQuotaError(this.lastError));
          }
          if (/429|rate.?limit/i.test(combined)) {
            this.cooldownUntil = Date.now() + 60_000;
            this.status = 'cooldown';
            this.lastError = 'DSH 触发速率限制 (429)';
            return finish(new WorkerRateLimitError(this.lastError, 60));
          }
          this.lastError = `DSH 退出码 ${code}: ${combined.slice(0, 300)}`;
          return finish(new Error(this.lastError));
        }
        this.authStatus = 'authenticated';
        this.lastError = '';
        finish(null, {
          text: stdout.trim(),
          modelUsed: job.model || this.model || 'deepseek-chat',
          estimatedCostCny: 0,
        });
      });

      // 通过 stdin 写入完整任务提示词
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
