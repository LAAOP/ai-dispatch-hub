import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import {
  BaseWorkerAdapter,
  WorkerAuthError,
  WorkerQuotaError,
  WorkerRateLimitError,
} from './base.js';
import { buildChildEnv, locateOpenCodeBin, redactSecrets } from '../utils/runtime.js';

/**
 * OpenCode CLI 无头适配器：
 * - 复用本机 OpenCode 桌面端内置 opencode-cli.exe 及已登录账号
 * - 强制使用 --standalone --auto --archived --format json 并通过 stdin 传参 + 立刻关闭 stdin，
 *   彻底避免非 TTY 管道阻塞与桌面端会话污染
 * - 原生解析 NDJSON 事件流：提取 sessionID（支撑同会话追单返修）、工具动作与精确 Token 用量
 * - 默认按 modelPrefixFilter ("opencode/") 仅暴露 OpenCode 官方永久免费模型
 */
export class OpenCodeCliAdapter extends BaseWorkerAdapter {
  constructor(config) {
    super(config);
    this.runningProcs = new Map();
    this.modelPrefixFilter = config.modelPrefixFilter ?? 'opencode/';
    this.loginHint = {
      command: `"${locateOpenCodeBin() || 'opencode'}" auth login`,
      instructions: '也可直接打开 OpenCode 桌面端完成登录，CLI 会自动共享账号登录态。',
    };
    this.quota = {
      source: 'ledger_estimate',
      currency: '',
      totalBalance: null,
      grantedBalance: null,
      toppedUpBalance: null,
      todayUsage: null,
      label: 'OpenCode 官方免费模型池',
      updatedAt: null,
    };
  }

  #runQuickCli(bin, args, timeoutMs = 15000) {
    const isCmd = bin.toLowerCase().endsWith('.cmd');
    return spawnSync(isCmd ? 'cmd.exe' : bin, isCmd ? ['/c', bin, ...args] : args, {
      env: buildChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    });
  }

  async probe({ verifyAuth = false } = {}) {
    this.lastProbeAt = new Date().toISOString();
    this.warnings = [];

    const bin = locateOpenCodeBin();
    if (!bin) {
      this.authStatus = 'not_installed';
      this.status = 'offline';
      this.lastError = '未检测到 opencode-cli.exe，请安装 OpenCode 桌面端或设置 OPENCODE_BIN';
      return this.getSnapshot();
    }

    // 1. 查 auth list 确认 OpenCode 官方账号登录态
    const authRes = this.#runQuickCli(bin, ['auth', 'list'], 10000);
    const authOut = `${authRes.stdout || ''}\n${authRes.stderr || ''}`;
    const accountLine = authOut
      .split(/\r?\n/)
      .find((line) => /^\s*OpenCode\s+/i.test(line));

    if (accountLine) {
      this.authStatus = 'authenticated';
      this.lastError = '';
      if (this.activeJobs === 0 && !['cooldown', 'quota_exhausted'].includes(this.status)) {
        this.status = 'idle';
      }
    } else if (authRes.status === 0) {
      // OpenCode 免费池允许匿名或已登账号，这里给出温和提示
      this.authStatus = 'authenticated';
      this.warnings.push('未检测到 OpenCode 账号记录，将使用默认免费通道；建议在桌面端登录获取更高配额。');
      if (this.activeJobs === 0) this.status = 'idle';
    } else {
      this.authStatus = 'need_login';
      this.status = 'offline';
      this.lastError = `OpenCode 状态探测异常: ${redactSecrets(authOut).slice(0, 200)}`;
      return this.getSnapshot();
    }

    // 2. 拉取可用模型清单，按前缀过滤（默认仅保留 opencode/ 官方免费模型）
    const modRes = this.#runQuickCli(bin, ['models'], 12000);
    if (modRes.status === 0) {
      const prefix = String(this.modelPrefixFilter || '');
      const rawLines = (modRes.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && s.includes('/') && !s.startsWith('ERROR'));

      const filtered = prefix ? rawLines.filter((id) => id.startsWith(prefix)) : rawLines;
      if (filtered.length > 0) {
        this.availableModels = filtered.map((id) => ({
          id,
          label: id,
          isFree: id.startsWith('opencode/') || /free|big-pickle/i.test(id),
        }));
        if (!this.model || !filtered.includes(this.model)) {
          this.model = filtered.find((m) => m.includes('deepseek')) || filtered[0];
        }
      }
    }

    const rawAccount = accountLine
      ? accountLine.replace(/\s+/g, ' ').trim().replace(/^OpenCode\s+/i, '').replace(/\s+stored$/i, '')
      : '';
    const maskedAccount = rawAccount.includes('@')
      ? `${rawAccount.slice(0, 2)}***@${rawAccount.split('@')[1]}`
      : rawAccount || '免费通道';
    this.quota = {
      ...this.quota,
      label: `官方免费模型池 (${maskedAccount}) · ${this.availableModels.length} 个免费模型`,
      updatedAt: new Date().toISOString(),
    };

    // 3. 深度鉴权实测
    if (verifyAuth && this.activeJobs === 0) {
      try {
        await this.execute(
          { id: `probe-${Date.now()}`, prompt: 'Reply with ONLY OK', cwd: process.cwd(), timeoutSec: 30 },
          {}
        );
      } catch (err) {
        this.lastError = redactSecrets(err.message);
      }
    }

    return this.getSnapshot();
  }

  async execute(job, ctx = {}) {
    const bin = locateOpenCodeBin();
    if (!bin) {
      this.authStatus = 'not_installed';
      throw new Error('未检测到 opencode-cli.exe');
    }

    const cwd = job.cwd ? path.resolve(job.cwd) : process.cwd();
    const timeoutMs = Math.max(25, job.timeoutSec || 600) * 1000;
    const modelToUse = job.model || this.model || 'opencode/deepseek-v4.1-flash-free';

    const args = ['run', '--standalone', '--format', 'json', '--auto', '--archived', '--model', modelToUse];
    if (job.sessionId) {
      args.push('--session', job.sessionId);
    }

    this.activeJobs += 1;
    this.currentJobIds.add(job.id);
    this.status = 'running';
    ctx.onStatus?.();
    ctx.onLog?.(`[OpenCode] 启动无头任务 (model=${modelToUse}, cwd=${cwd})`);

    const isCmd = bin.toLowerCase().endsWith('.cmd');
    const child = spawn(isCmd ? 'cmd.exe' : bin, isCmd ? ['/c', bin, ...args] : args, {
      cwd,
      env: buildChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.runningProcs.set(job.id, child);

    return new Promise((resolve, reject) => {
      const textParts = [];
      let stderrBuf = '';
      let rawStdoutFallback = '';
      let sessionId = job.sessionId || '';
      let tokensIn = 0;
      let tokensOut = 0;
      let settled = false;

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          rl.close();
        } catch {
          // ignore
        }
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
        finish(new Error(`OpenCode 任务超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        rawStdoutFallback += `${trimmed}\n`;
        let evt;
        try {
          evt = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (evt.sessionID) sessionId = evt.sessionID;

        if (evt.type === 'text' && evt.part?.text) {
          textParts.push(evt.part.text);
          const firstLine = redactSecrets(evt.part.text).split(/\r?\n/)[0].slice(0, 140);
          if (firstLine) ctx.onLog?.(firstLine);
        } else if (evt.type === 'tool_use' || evt.part?.type === 'tool') {
          const toolName = evt.part?.tool || evt.tool || evt.part?.name || 'tool';
          if (this.activeTaskInfo) {
            this.activeTaskInfo.lastAction = `执行工具: ${toolName}`;
          }
          ctx.onLog?.(`[tool] ${toolName}`);
        } else if (evt.type === 'step_finish' && evt.part?.tokens) {
          tokensIn += evt.part.tokens.input || 0;
          tokensOut += evt.part.tokens.output || 0;
        } else if (evt.type === 'error') {
          const errMsg = redactSecrets(evt.error?.message || evt.message || JSON.stringify(evt));
          stderrBuf += `\n${errMsg}`;
        }
      });

      child.stderr.on('data', (chunk) => {
        const str = redactSecrets(chunk.toString('utf8'));
        stderrBuf += str;
      });

      child.on('error', (err) => finish(new Error(`OpenCode 进程启动失败: ${err.message}`)));

      child.on('close', (code) => {
        const combined = `${stderrBuf}\n${rawStdoutFallback}`.trim();
        if (code !== 0) {
          if (/Free usage limit reached|quota|insufficient/i.test(combined)) {
            this.cooldownUntil = Date.now() + 300_000; // 免费动态配额触顶冷却 5 分钟
            this.status = 'cooldown';
            this.lastError = 'OpenCode 免费动态额度暂时触顶，已进入冷却等待恢复';
            return finish(new WorkerRateLimitError(this.lastError, 300));
          }
          if (/429|rate.?limit|too many requests/i.test(combined)) {
            this.cooldownUntil = Date.now() + 90_000;
            this.status = 'cooldown';
            this.lastError = 'OpenCode 触发速率限制 (429)';
            return finish(new WorkerRateLimitError(this.lastError, 90));
          }
          if (/401|403|unauthorized|invalid credential/i.test(combined)) {
            this.authStatus = 'need_login';
            this.status = 'offline';
            this.lastError = 'OpenCode 鉴权失败，请检查桌面端登录态';
            return finish(new WorkerAuthError(this.lastError));
          }
          this.lastError = `OpenCode 退出码 ${code}: ${redactSecrets(combined).slice(0, 300)}`;
          return finish(new Error(this.lastError));
        }

        const finalText = textParts.join('\n').trim();
        this.authStatus = 'authenticated';
        this.lastError = '';
        finish(null, {
          text: finalText || '(OpenCode 任务已完成)',
          sessionId,
          tokensIn,
          tokensOut,
          modelUsed: modelToUse,
          estimatedCostCny: 0,
        });
      });

      // 通过 stdin 写入完整任务指令并立即关闭 stdin 触发执行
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
