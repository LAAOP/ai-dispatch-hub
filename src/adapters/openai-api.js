import fs from 'node:fs';
import path from 'node:path';
import {
  BaseWorkerAdapter,
  WorkerAuthError,
  WorkerQuotaError,
  WorkerRateLimitError,
} from './base.js';
import { fetchDeepSeekBalance, readEnvVar, redactSecrets } from '../utils/runtime.js';

function formatFetchError(err) {
  const base = err?.message || String(err);
  const cause = err?.cause;
  if (!cause) return base;
  const code = cause.code || cause.name || '';
  const detail = cause.message || '';
  return `${base}${code ? ` [${code}]` : ''}${detail && detail !== base ? `: ${detail}` : ''}`;
}

/**
 * 通用 OpenAI-Compatible API 适配器：
 * - 首批内置：腾讯 TokenHub（官方免费赠送池）、DeepSeek 官方 API 及未来任意兼容 OpenAI 接口
 * - 采用 SSE 流式传输（stream: true + include_usage）防止生成长代码/大文档时因静默等待触发 fetch failed / 网关 RST
 * - costTier 为 free 或 granted（或官方赠送余额 > 0）时严格按 0 元计费，不污染付费预算
 */
export class OpenAiApiAdapter extends BaseWorkerAdapter {
  constructor(config) {
    super(config);
    this.baseUrl = (config.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
    this.apiKeyEnv = config.apiKeyEnv || '';
    this.balanceUrl = config.balanceUrl || '';
    this.modelFilter = config.modelFilter || 'all'; // 'all' | 'chat'
    this.quotaLabel = config.quotaLabel || '';
    this.controllers = new Map();
    this.pricePer1MInputCny = Number.isFinite(config.pricePer1MInputCny) ? config.pricePer1MInputCny : 2.0;
    this.pricePer1MOutputCny = Number.isFinite(config.pricePer1MOutputCny) ? config.pricePer1MOutputCny : 8.0;
  }

  #getApiKey() {
    if (this.config.apiKey) return this.config.apiKey;
    if (this.apiKeyEnv) return readEnvVar(this.apiKeyEnv);
    return '';
  }

  async probe() {
    this.lastProbeAt = new Date().toISOString();
    this.warnings = [];

    const apiKey = this.#getApiKey();
    const isLocalOllama = /127\.0\.0\.1|localhost/i.test(this.baseUrl);
    if (!apiKey && !isLocalOllama) {
      this.authStatus = 'need_login';
      this.status = 'offline';
      this.lastError = this.apiKeyEnv ? `未配置环境变量 ${this.apiKeyEnv}` : '未配置 API Key';
      this.quota = { ...this.quota, label: '缺少 API Key', updatedAt: new Date().toISOString() };
      return this.getSnapshot();
    }

    if (this.balanceUrl) {
      const bal = await fetchDeepSeekBalance({ apiKey, balanceUrl: this.balanceUrl });
      if (bal.ok) {
        this.authStatus = 'authenticated';
        this.lastError = '';
        if (!bal.isAvailable || bal.totalBalance <= 0) {
          this.status = 'quota_exhausted';
          this.lastError = 'API 账户余额为 0';
        } else if (this.activeJobs === 0) {
          this.status = 'idle';
        }
        this.quota = {
          source: 'api_exact',
          currency: bal.currency,
          totalBalance: bal.totalBalance,
          grantedBalance: bal.grantedBalance,
          toppedUpBalance: bal.toppedUpBalance,
          todayUsage: null,
          label: `总余额 ¥${bal.totalBalance.toFixed(2)} (赠 ¥${bal.grantedBalance.toFixed(2)} / 充 ¥${bal.toppedUpBalance.toFixed(2)})`,
          updatedAt: new Date().toISOString(),
        };
        return this.getSnapshot();
      }
      if (bal.authFailed) {
        this.authStatus = 'invalid_key';
        this.status = 'offline';
        this.lastError = `API Key 认证失败 (${bal.error})`;
        return this.getSnapshot();
      }
      this.warnings.push(`余额探测失败 (${bal.error})`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: controller.signal,
      });
      if (resp.status === 401 || resp.status === 403) {
        this.authStatus = 'invalid_key';
        this.status = 'offline';
        this.lastError = `API Key 无效 (HTTP ${resp.status})`;
      } else if (resp.ok) {
        this.authStatus = 'authenticated';
        if (this.activeJobs === 0) this.status = 'idle';
        this.lastError = '';
        const json = await resp.json().catch(() => null);
        if (Array.isArray(json?.data) && json.data.length > 0) {
          const nonChatRe =
            /(?:^|[-_/])(3d|hi3d|nomas|video|image|speech|tts|asr|music|embedding|rigging|dubbing|realtime|simulmt|humanactor|previs|panorama|world2|texture|polygen|uv|motion|retopology|smartsegment|voice|indextts|vision-video)(?:$|[-_/0-9.])/i;
          let list = json.data.filter((m) => !m.status || m.status === 'online');
          if (this.modelFilter === 'chat') {
            list = list.filter((m) => !nonChatRe.test(String(m.id || '')));
          }
          if (list.length > 0) {
            this.availableModels = list.slice(0, 60).map((m) => ({
              id: m.id,
              label: m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id,
              isFree: this.costTier === 'free' || this.costTier === 'granted' || /:free$/i.test(m.id),
            }));
          }
        }
        const defaultLabel =
          this.quotaLabel ||
          (this.costTier === 'free'
            ? '免费 API 通道'
            : this.costTier === 'granted'
            ? '官方赠送额度池'
            : 'API 连通（按量计费）');
        this.quota = {
          ...this.quota,
          source: this.costTier === 'free' || this.costTier === 'granted' ? 'ledger_estimate' : this.quota.source,
          label: `${defaultLabel} · 已载入 ${this.availableModels.length} 个在线模型`,
          updatedAt: new Date().toISOString(),
        };
      } else {
        this.authStatus = 'authenticated';
        if (this.activeJobs === 0) this.status = 'idle';
        this.warnings.push(`GET /models 返回 HTTP ${resp.status}`);
      }
    } catch (err) {
      this.warnings.push(`网络探测异常: ${formatFetchError(err)}`);
      if (this.authStatus === 'unknown') {
        this.authStatus = apiKey || isLocalOllama ? 'authenticated' : 'need_login';
      }
    } finally {
      clearTimeout(timer);
    }

    return this.getSnapshot();
  }

  async #callChatOnce({ apiKey, modelToUse, messages, idleTimeoutMs, controller, onStreamLine }) {
    let idleTimer = null;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(new Error('IDLE_TIMEOUT')), idleTimeoutMs);
    };
    resetIdle();

    try {
      const resp = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: modelToUse,
          messages,
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal: controller.signal,
      });

      if (resp.status === 401 || resp.status === 403) {
        this.authStatus = 'invalid_key';
        this.status = 'offline';
        this.lastError = `API 认证失败 (HTTP ${resp.status})`;
        throw new WorkerAuthError(this.lastError);
      }
      if (resp.status === 402) {
        this.status = 'quota_exhausted';
        this.lastError = 'API 余额不足 (HTTP 402)';
        throw new WorkerQuotaError(this.lastError);
      }
      if (resp.status === 429) {
        this.cooldownUntil = Date.now() + 60_000;
        this.status = 'cooldown';
        this.lastError = 'API 触发限流 (HTTP 429)';
        throw new WorkerRateLimitError(this.lastError, 60);
      }

      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      if (!resp.ok) {
        const rawText = await resp.text().catch(() => '');
        const clean = redactSecrets(rawText.slice(0, 400));
        if (/insufficient.?balance|quota/i.test(clean)) {
          this.status = 'quota_exhausted';
          throw new WorkerQuotaError(`余额/额度不足: ${clean}`);
        }
        throw new Error(`API 请求失败 (HTTP ${resp.status}): ${clean}`);
      }

      // 兼容不支持 SSE 直接返回 JSON 的网关
      if (!contentType.includes('text/event-stream') || !resp.body) {
        const data = JSON.parse(await resp.text());
        const choice = data?.choices?.[0]?.message || {};
        return {
          content: String(choice.content || '').trim(),
          reasoning: String(choice.reasoning_content || '').trim(),
          tokensIn: data?.usage?.prompt_tokens || 0,
          tokensOut: data?.usage?.completion_tokens || 0,
          modelUsed: data?.model || modelToUse,
        };
      }

      // 标准 SSE 流式解析：持续保活，永不因静默等待触发 headersTimeout / 网关 RST
      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let sseBuffer = '';
      let content = '';
      let reasoning = '';
      let lineBuf = '';
      let tokensIn = 0;
      let tokensOut = 0;
      let modelUsed = modelToUse;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdle();
        sseBuffer += decoder.decode(value, { stream: true });

        let nlIdx;
        while ((nlIdx = sseBuffer.indexOf('\n')) !== -1) {
          const rawLine = sseBuffer.slice(0, nlIdx).trim();
          sseBuffer = sseBuffer.slice(nlIdx + 1);
          if (!rawLine || !rawLine.startsWith('data:')) continue;
          const payload = rawLine.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          let parsed;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }
          if (parsed.model) modelUsed = parsed.model;
          if (parsed.usage) {
            tokensIn = parsed.usage.prompt_tokens || tokensIn;
            tokensOut = parsed.usage.completion_tokens || tokensOut;
          }
          const delta = parsed?.choices?.[0]?.delta;
          if (!delta) continue;
          if (delta.reasoning_content) {
            reasoning += delta.reasoning_content;
          }
          if (delta.content) {
            content += delta.content;
            lineBuf += delta.content;
            let lIdx;
            while ((lIdx = lineBuf.indexOf('\n')) !== -1) {
              const outLine = lineBuf.slice(0, lIdx).trim();
              lineBuf = lineBuf.slice(lIdx + 1);
              if (outLine) onStreamLine?.(outLine);
            }
          }
        }
      }
      if (lineBuf.trim()) onStreamLine?.(lineBuf.trim());

      return {
        content: content.trim(),
        reasoning: reasoning.trim(),
        tokensIn,
        tokensOut,
        modelUsed,
      };
    } finally {
      clearTimeout(idleTimer);
    }
  }

  async execute(job, ctx = {}) {
    const apiKey = this.#getApiKey();
    const isLocalOllama = /127\.0\.0\.1|localhost/i.test(this.baseUrl);
    if (!apiKey && !isLocalOllama) {
      this.authStatus = 'need_login';
      throw new WorkerAuthError(`API Worker (${this.id}) 缺少 API Key`);
    }

    const modelToUse = job.model || this.model || 'deepseek-chat';
    // 流式空闲超时（每收到一个 token chunk 自动重置，长代码也能稳稳跑完）
    const idleTimeoutMs = Math.max(45, Math.min(job.timeoutSec || 300, 300)) * 1000;
    const hardTimeoutMs = Math.max(job.timeoutSec || 600, 600) * 1000;
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const hardTimer = setTimeout(() => controller.abort(new Error('HARD_TIMEOUT')), hardTimeoutMs);

    this.activeJobs += 1;
    this.currentJobIds.add(job.id);
    this.status = 'running';
    ctx.onStatus?.();
    ctx.onLog?.(`[API/${this.id}] 流式请求模型 ${modelToUse} ...`);

    const messages = [];
    if (job.systemPrompt) messages.push({ role: 'system', content: job.systemPrompt });
    messages.push({ role: 'user', content: job.prompt });

    try {
      let streamResult = null;
      const maxNetworkRetries = 1;

      for (let attempt = 0; attempt <= maxNetworkRetries; attempt += 1) {
        try {
          let receivedAnyChunk = false;
          streamResult = await this.#callChatOnce({
            apiKey,
            modelToUse,
            messages,
            idleTimeoutMs,
            controller,
            onStreamLine: (line) => {
              receivedAnyChunk = true;
              ctx.onLog?.(line.slice(0, 160));
            },
          });
          break;
        } catch (err) {
          const isAuthOrQuota =
            err instanceof WorkerAuthError ||
            err instanceof WorkerQuotaError ||
            err instanceof WorkerRateLimitError;
          if (isAuthOrQuota || controller.signal.aborted || attempt >= maxNetworkRetries) {
            throw err;
          }
          // 瞬时网络抖动（如 ECONNRESET / fetch failed）自动短暂退避重试 1 次
          ctx.onLog?.(`[API/${this.id}] 网络瞬断 (${formatFetchError(err)})，2 秒后自动重试...`);
          await new Promise((r) => setTimeout(r, 2000));
        }
      }

      const content = streamResult?.content || '';
      const reasoning = streamResult?.reasoning || '';
      const tokensIn = streamResult?.tokensIn || 0;
      const tokensOut = streamResult?.tokensOut || 0;

      // 关键修复：costTier 为 free 或 granted（如腾讯 TokenHub 免费赠送池），均严格计 ¥0.00，绝不污染今日付费统计
      const isFreeOrGranted =
        this.costTier === 'free' ||
        this.costTier === 'granted' ||
        (typeof this.quota.grantedBalance === 'number' && this.quota.grantedBalance > 0);

      const estimatedCostCny = isFreeOrGranted
        ? 0
        : Number((((tokensIn * this.pricePer1MInputCny) + (tokensOut * this.pricePer1MOutputCny)) / 1_000_000).toFixed(6));

      ctx.onLog?.(
        `[API/${this.id}] 流式完成 | tokens=${tokensIn}+${tokensOut} | 费用=${isFreeOrGranted ? '¥0 (免费/赠送)' : `¥${estimatedCostCny}`}`
      );

      if (job.outputFile && content) {
        const outPath = path.isAbsolute(job.outputFile)
          ? job.outputFile
          : path.resolve(job.cwd || process.cwd(), job.outputFile);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, content, 'utf8');
        ctx.onLog?.(`[API/${this.id}] 已将结果写入文件: ${outPath}`);
      }

      this.authStatus = 'authenticated';
      this.lastError = '';
      return {
        text: content || reasoning,
        tokensIn,
        tokensOut,
        estimatedCostCny,
        modelUsed: streamResult?.modelUsed || modelToUse,
      };
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        const reason = String(controller.signal.reason?.message || '');
        if (reason === 'IDLE_TIMEOUT') {
          throw new Error(`API 流式输出空闲超时 (${Math.round(idleTimeoutMs / 1000)}s 无新字节)`);
        }
        throw new Error(`API 任务已取消或总时长超时 (${Math.round(hardTimeoutMs / 1000)}s)`);
      }
      if (
        err instanceof WorkerAuthError ||
        err instanceof WorkerQuotaError ||
        err instanceof WorkerRateLimitError
      ) {
        throw err;
      }
      throw new Error(`API 网络/连接异常: ${redactSecrets(formatFetchError(err))}`);
    } finally {
      clearTimeout(hardTimer);
      this.controllers.delete(job.id);
      this.activeJobs = Math.max(0, this.activeJobs - 1);
      this.currentJobIds.delete(job.id);
      if (this.activeJobs === 0 && this.status === 'running') this.status = 'idle';
      ctx.onStatus?.();
    }
  }

  async cancel(jobId) {
    const c = this.controllers.get(jobId);
    if (!c) return false;
    c.abort(new Error('USER_CANCELLED'));
    this.controllers.delete(jobId);
    return true;
  }

  async shutdown() {
    for (const [, c] of this.controllers) {
      c.abort(new Error('SHUTDOWN'));
    }
    this.controllers.clear();
  }
}
