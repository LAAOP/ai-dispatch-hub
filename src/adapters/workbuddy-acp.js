import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import {
  BaseWorkerAdapter,
  WorkerAuthError,
  WorkerQuotaError,
  WorkerRateLimitError,
} from './base.js';
import {
  buildChildEnv,
  isWindowsProcessRunning,
  locateCodeBuddyEntry,
  locateModernNode,
  redactSecrets,
} from '../utils/runtime.js';

/**
 * WorkBuddy / CodeBuddy 常驻 ACP 长连接适配器：
 * - 单进程常驻长连接（codebuddy --acp -y --permission-mode bypassPermissions）
 * - 逐项任务使用 session/new 隔离上下文，同任务返修可复用 sessionId
 * - 避免 -p 短进程 20-25 分钟 401 掉线与多进程并发刷 Refresh Token 互踢
 * - 收到流式 session/update 实时推送日志并刷新空闲超时
 */
export class WorkBuddyAcpAdapter extends BaseWorkerAdapter {
  constructor(config) {
    super({
      ...config,
      maxConcurrency: 1, // 严防并发刷 Refresh Token 互踢，强制单连接串行
    });
    this.child = null;
    this.rl = null;
    this.alive = false;
    this.initialized = false;
    this.manualClosing = false;
    this.connectionState = 'disconnected';
    this.pending = new Map();
    this.nextId = 1;
    this.startPromise = null;
    this.activeTextChunks = [];
    this.activeLineBuffer = '';
    this.activeLogCb = null;
    this.activeSessionId = '';
    this.activeJobId = '';
    this.loginHint = {
      command:
        '$env:PATH = "$env:LOCALAPPDATA\\Programs\\DeepSeek Harness\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin;$env:PATH"; npx -y @tencent-ai/codebuddy-code',
      instructions: '请先退出右下角 WorkBuddy 桌面端，打开终端运行上述命令后执行 /logout 再 /login，发一句 hi 确认回复后 /exit 即可。',
    };
    this.quota = {
      source: 'ledger_estimate',
      currency: '积分',
      totalBalance: null,
      grantedBalance: null,
      toppedUpBalance: null,
      todayUsage: null,
      label: '官方免费积分 / 零积分模型',
      updatedAt: null,
    };
  }

  #checkDesktopConflict() {
    this.warnings = [];
    if (isWindowsProcessRunning('WorkBuddy.exe')) {
      this.warnings.push('检测到 WorkBuddy 桌面端正在运行：同账号可能触发登录态互踢，建议派活时退出桌面端。');
    }
  }

  async #ensureStarted(cwd) {
    if (this.alive && this.child && this.initialized) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      const entry = locateCodeBuddyEntry();
      if (!entry) {
        this.authStatus = 'not_installed';
        this.status = 'offline';
        this.lastError = '未找到 @tencent-ai/codebuddy-code，请运行 npx -y @tencent-ai/codebuddy-code 完成安装与登录';
        throw new Error(this.lastError);
      }

      const nodeBin = locateModernNode();
      const args = [entry.path, '--acp', '-y', '--permission-mode', 'bypassPermissions'];
      if (this.model) args.push('--model', this.model);

      this.initialized = false;
      this.manualClosing = false;
      this.connectionState = 'reconnecting';
      this.child = spawn(nodeBin, args, {
        cwd: cwd || process.cwd(),
        env: buildChildEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.alive = true;

      this.child.on('exit', (code, signal) => {
        const wasManual = this.manualClosing;
        this.alive = false;
        this.initialized = false;
        this.connectionState = 'disconnected';
        this.child = null;
        if (!wasManual && this.activeJobs === 0) {
          this.status = 'error';
          this.lastError = `WorkBuddy ACP 长连接已断开 (code=${code})，可点击「一键重连」恢复`;
        }
        for (const [, p] of this.pending) {
          p.reject(
            new Error(
              wasManual
                ? 'WorkBuddy ACP 任务已中止并重置连接'
                : `WorkBuddy ACP 常驻进程意外退出 (code=${code}, signal=${signal})`
            )
          );
        }
        this.pending.clear();
      });

      this.child.stderr.on('data', (d) => {
        const s = redactSecrets(d.toString().trim());
        if (s && !s.includes('Git Bash not detected')) {
          this.activeLogCb?.(`[ACP stderr] ${s.slice(0, 300)}`);
        }
      });

      this.rl = readline.createInterface({ input: this.child.stdout });
      this.rl.on('line', (line) => this.#handleLine(line));

      await this.#sendRpc(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'ai-dispatch-hub', version: '1.0.0' },
        },
        30000
      );
      this.initialized = true;
      this.connectionState = 'connected';
    })();

    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  #classifyRpcError(errObj) {
    const errData = errObj?.data || {};
    const msg = redactSecrets(errObj?.message || JSON.stringify(errObj));
    const detail = redactSecrets(errData.details || '');
    const combined = `${msg} ${detail}`;

    if (
      errData.statusCode === 401 ||
      errData.category === 'auth' ||
      /401|Authentication required|unauthorized|login/i.test(combined)
    ) {
      this.authStatus = 'need_login';
      this.status = 'offline';
      this.lastError = `401 登录态过期，请关闭桌面端后在 codebuddy TUI 执行 /logout 再 /login`;
      return new WorkerAuthError(this.lastError, errObj);
    }

    if (
      /quota_balance_exhausted|insufficient_quota|quota_token_limit|20097|额度不足|积分不足/i.test(combined)
    ) {
      this.status = 'quota_exhausted';
      this.lastError = `WorkBuddy 积分/额度耗尽: ${combined.slice(0, 200)}`;
      return new WorkerQuotaError(this.lastError, errObj);
    }

    if (errData.statusCode === 429 || /429|rate.?limit|quota_request_limit|too many requests/i.test(combined)) {
      this.cooldownUntil = Date.now() + 60_000;
      this.status = 'cooldown';
      this.lastError = `触发速率限制 (429): ${combined.slice(0, 200)}`;
      return new WorkerRateLimitError(this.lastError, 60, errObj);
    }

    return new Error(`WorkBuddy ACP Error (${errObj?.code ?? 'unknown'}): ${combined.slice(0, 300)}`);
  }

  #handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }

    // RPC 响应
    if (obj.id !== undefined && this.pending.has(obj.id)) {
      const p = this.pending.get(obj.id);
      this.pending.delete(obj.id);
      if (obj.error) {
        p.reject(this.#classifyRpcError(obj.error));
      } else {
        p.resolve(obj.result);
      }
      return;
    }

    // 服务端反向权限确认：自动放行
    if (obj.id !== undefined && obj.method === 'session/request_permission') {
      const options = obj.params?.options || [];
      const allow = options.find((o) => o.kind === 'allow_always' || o.kind === 'allow_once') || options[0];
      try {
        this.child?.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: obj.id,
            result: { outcome: { outcome: 'selected', optionId: allow?.optionId || 'allow' } },
          }) + '\n'
        );
      } catch {
        // ignore
      }
      return;
    }

    // 流式进度通知
    if (obj.method === 'session/update') {
      for (const [, p] of this.pending) {
        if (typeof p.touch === 'function') p.touch();
      }
      const upd = obj.params?.update || {};
      if (upd.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text') {
        const chunk = upd.content.text || '';
        this.activeTextChunks.push(chunk);
        this.activeLineBuffer += chunk;
        // 按换行符批量刷入直播流，避免每个 token 碎片单占一行时间戳
        let nlIdx;
        while ((nlIdx = this.activeLineBuffer.indexOf('\n')) !== -1) {
          const line = this.activeLineBuffer.slice(0, nlIdx).trim();
          this.activeLineBuffer = this.activeLineBuffer.slice(nlIdx + 1);
          if (line) this.activeLogCb?.(line);
        }
      } else if (upd.sessionUpdate === 'tool_call') {
        const title = upd.title || upd.toolCallId || 'tool';
        if (this.activeTaskInfo) {
          this.activeTaskInfo.lastAction = `执行工具: ${title}`;
        }
        this.activeLogCb?.(`[tool] ${title}`);
      }
    }
  }

  #sendRpc(method, params, timeoutMs = 600_000) {
    if (!this.alive || !this.child) {
      return Promise.reject(new Error('WorkBuddy ACP 常驻进程未运行'));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    const hardCapMs = Math.max(timeoutMs * 2, 1_200_000);

    return new Promise((resolve, reject) => {
      let idleTimer = null;
      const fail = (reason) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(idleTimer);
        clearTimeout(hardTimer);
        reject(new Error(reason));
      };
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => fail(`WorkBuddy ACP ${method} 无流式响应超时 (${Math.round(timeoutMs / 1000)}s)`),
          timeoutMs
        );
      };
      const hardTimer = setTimeout(
        () => fail(`WorkBuddy ACP ${method} 总时长超时 (${Math.round(hardCapMs / 1000)}s)`),
        hardCapMs
      );
      resetIdle();
      this.pending.set(id, {
        touch: resetIdle,
        resolve: (v) => {
          clearTimeout(idleTimer);
          clearTimeout(hardTimer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(idleTimer);
          clearTimeout(hardTimer);
          reject(e);
        },
      });
      this.child.stdin.write(payload);
    });
  }

  #updateModelsFromSession(res) {
    if (!Array.isArray(res?.models?.availableModels)) return;
    this.availableModels = res.models.availableModels.map((m) => {
      const id = m.modelId || m.id || '';
      const desc = m.description || m.name || id;
      const isFree = /x0\.00|free|零积分/i.test(`${id} ${desc}`);
      return {
        id,
        label: desc && desc !== id ? `${id} (${desc})` : id,
        isFree,
      };
    });
    const zeroModels = this.availableModels.filter((m) => m.isFree).map((m) => m.id);
    if (zeroModels.length > 0 && !this.freeModel) {
      this.freeModel = zeroModels[0];
    }
    const freeTag = zeroModels.length ? `含 ${zeroModels.length} 个零积分模型 (${zeroModels.slice(0, 2).join(', ')})` : '官方赠送积分';
    this.quota = {
      ...this.quota,
      label: `${freeTag} · 共 ${this.availableModels.length} 个模型`,
      updatedAt: new Date().toISOString(),
    };
  }

  async #createSession(cwd, modelOverride) {
    const res = await this.#sendRpc('session/new', { cwd: cwd || process.cwd(), mcpServers: [] }, 30000);
    this.#updateModelsFromSession(res);
    const targetModel = modelOverride || this.model;
    if (targetModel && res?.sessionId && res?.models?.currentModelId !== targetModel) {
      const hasTarget = this.availableModels.some((m) => m.id === targetModel);
      if (hasTarget) {
        try {
          await this.#sendRpc('session/set_model', { sessionId: res.sessionId, modelId: targetModel }, 15000);
        } catch {
          // ignore if already selected
        }
      }
    }
    return res.sessionId;
  }

  async probe({ verifyAuth = false } = {}) {
    this.lastProbeAt = new Date().toISOString();
    this.#checkDesktopConflict();

    const entry = locateCodeBuddyEntry();
    if (!entry) {
      this.authStatus = 'not_installed';
      this.status = 'offline';
      this.lastError = '未找到 @tencent-ai/codebuddy-code CLI';
      return this.getSnapshot();
    }

    // 正在执行任务时不打断常驻连接，直接返回当前运行快照
    if (this.activeJobs > 0) {
      return this.getSnapshot();
    }

    try {
      await this.#ensureStarted(process.cwd());
      const sid = await this.#createSession(process.cwd(), this.model);
      if (verifyAuth) {
        await this.#sendRpc(
          'session/prompt',
          { sessionId: sid, prompt: [{ type: 'text', text: 'Reply with ONLY OK' }] },
          35000
        );
        this.authStatus = 'authenticated';
        this.status = 'idle';
        this.lastError = '';
      } else if (this.authStatus === 'unknown' || this.authStatus === 'not_installed') {
        // 仅握手成功拿到模型列表，标记为已就绪（首次派活或点「深度探测」时会真校验 401）
        this.authStatus = 'authenticated';
        this.status = 'idle';
        this.lastError = '';
      }
    } catch (err) {
      if (err instanceof WorkerAuthError) {
        this.authStatus = 'need_login';
        this.status = 'offline';
      } else if (err instanceof WorkerQuotaError) {
        this.status = 'quota_exhausted';
      } else if (err instanceof WorkerRateLimitError) {
        this.status = 'cooldown';
      } else {
        this.status = 'error';
        this.lastError = redactSecrets(err.message);
      }
    }
    return this.getSnapshot();
  }

  async execute(job, ctx = {}) {
    this.#checkDesktopConflict();
    const cwd = job.cwd ? path.resolve(job.cwd) : process.cwd();
    const timeoutMs = Math.max(30, job.timeoutSec || 600) * 1000;
    const modelToUse = job.model || this.model;

    this.activeJobs += 1;
    this.currentJobIds.add(job.id);
    this.activeJobId = job.id;
    this.activeTextChunks = [];
    this.activeLineBuffer = '';
    this.activeLogCb = ctx.onLog || null;
    this.status = 'running';
    ctx.onStatus?.();

    try {
      await this.#ensureStarted(cwd);
      let sid = job.sessionId || '';
      if (!sid) {
        sid = await this.#createSession(cwd, modelToUse);
      }
      this.activeSessionId = sid;
      ctx.onLog?.(`[WorkBuddy ACP] 会话 ${sid} 已就绪，模型: ${modelToUse || 'default'}`);

      const res = await this.#sendRpc(
        'session/prompt',
        { sessionId: sid, prompt: [{ type: 'text', text: job.prompt }] },
        timeoutMs
      );
      if (this.activeLineBuffer.trim()) {
        this.activeLogCb?.(this.activeLineBuffer.trim());
        this.activeLineBuffer = '';
      }
      this.authStatus = 'authenticated';
      this.lastError = '';
      return {
        text: this.activeTextChunks.join('').trim() || `(stopReason=${res?.stopReason || 'end_turn'})`,
        sessionId: sid,
        modelUsed: modelToUse || this.model,
        estimatedCostCny: 0,
      };
    } catch (err) {
      if (!(err instanceof WorkerAuthError || err instanceof WorkerQuotaError || err instanceof WorkerRateLimitError)) {
        this.lastError = redactSecrets(err.message);
      }
      throw err;
    } finally {
      this.activeJobs = Math.max(0, this.activeJobs - 1);
      this.currentJobIds.delete(job.id);
      this.activeJobId = '';
      this.activeLogCb = null;
      if (this.status === 'running') this.status = 'idle';
      ctx.onStatus?.();
    }
  }

  async cancel(jobId) {
    if (this.activeJobId !== jobId) return false;
    // 取消当前任务后安全重建常驻连接，避免残留「连接已关闭」报错
    await this.shutdown();
    this.lastError = '';
    this.status = 'idle';
    return true;
  }

  async shutdown() {
    this.manualClosing = true;
    this.alive = false;
    this.initialized = false;
    this.connectionState = 'disconnected';
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    try {
      this.child?.kill();
    } catch {
      // ignore
    }
    this.child = null;
    this.rl = null;
    for (const [, p] of this.pending) {
      p.reject(new Error('WorkBuddy ACP 任务已中止'));
    }
    this.pending.clear();
  }
}
