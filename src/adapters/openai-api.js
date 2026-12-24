import fs from 'node:fs';
import path from 'node:path';
import {
  BaseWorkerAdapter,
  WorkerAuthError,
  WorkerQuotaError,
  WorkerRateLimitError,
} from './base.js';
import { fetchDeepSeekBalance, readEnvVar, redactSecrets } from '../utils/runtime.js';

/**
 * 通用 OpenAI-Compatible API 适配器：
 * - 首批内置：DeepSeek 官方 API（精确查询赠送余额 granted_balance 与充值余额 topped_up_balance）
 * - 后续可扩展：OpenRouter、硅基流动、智谱、豆包、本地 Ollama 等任意兼容 OpenAI Chat Completions 接口
 * - 擅长纯文本分析、写文档、翻译、资料整理与轻量代码生成；传入 outputFile 时自动落盘到工作区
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
    // 默认单价估算（CNY / 1M tokens，仅作账本参考；DeepSeek V3/Chat 近似值）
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

    // 1. 若配置了余额查询端点（如 DeepSeek 官方 /user/balance）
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

    // 2. 通用 OpenAI-Compatible 端点：尝试只读 GET /models 验证 Key 与拉取模型清单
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
            /(?:^|[-_/])(3d|video|image|speech|tts|asr|music|embedding|rigging|dubbing|realtime|simulmt|humanactor|previs|panorama|world2|texture|polygen|uv|motion|retopology|smartsegment|voice|indextts|vision-video)(?:$|[-_/0-9.])/i;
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
      this.warnings.push(`网络探测异常: ${err?.message || err}`);
      if (this.authStatus === 'unknown') {
        this.authStatus = apiKey || isLocalOllama ? 'authenticated' : 'need_login';
      }
    } finally {
      clearTimeout(timer);
    }

    return this.getSnapshot();
  }

  async execute(job, ctx = {}) {
    const apiKey = this.#getApiKey();
    const isLocalOllama = /127\.0\.0\.1|localhost/i.test(this.baseUrl);
    if (!apiKey && !isLocalOllama) {
      this.authStatus = 'need_login';
      throw new WorkerAuthError(`API Worker (${this.id}) 缺少 API Key`);
    }

    const modelToUse = job.model || this.model || 'deepseek-chat';
    const timeoutMs = Math.max(15, job.timeoutSec || 300) * 1000;
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    this.activeJobs += 1;
    this.currentJobIds.add(job.id);
    this.status = 'running';
    ctx.onStatus?.();
    ctx.onLog?.(`[API/${this.id}] 请求模型 ${modelToUse} ...`);

    try {
      const messages = [];
      if (job.systemPrompt) {
        messages.push({ role: 'system', content: job.systemPrompt });
      }
      messages.push({ role: 'user', content: job.prompt });

      const resp = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: modelToUse,
          messages,
          stream: false,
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

      const rawText = await resp.text();
      if (!resp.ok) {
        const clean = redactSecrets(rawText.slice(0, 400));
        if (/insufficient.?balance|quota/i.test(clean)) {
          this.status = 'quota_exhausted';
          throw new WorkerQuotaError(`余额/额度不足: ${clean}`);
        }
        throw new Error(`API 请求失败 (HTTP ${resp.status}): ${clean}`);
      }

      const data = JSON.parse(rawText);
      const choice = data?.choices?.[0]?.message || {};
      const content = String(choice.content || '').trim();
      const reasoning = choice.reasoning_content ? String(choice.reasoning_content).trim() : '';
      const tokensIn = data?.usage?.prompt_tokens || 0;
      const tokensOut = data?.usage?.completion_tokens || 0;
      const isFree = this.costTier === 'free' || (typeof this.quota.grantedBalance === 'number' && this.quota.grantedBalance > 0);
      const estimatedCostCny = isFree
        ? 0
        : Number((((tokensIn * this.pricePer1MInputCny) + (tokensOut * this.pricePer1MOutputCny)) / 1_000_000).toFixed(6));

      ctx.onLog?.(`[API/${this.id}] 完成 | tokens=${tokensIn}+${tokensOut} | 估算费用=¥${estimatedCostCny}`);

      // 若指定了输出文件（写文档/翻译/分析报告），自动落盘到目标目录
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
        modelUsed: data?.model || modelToUse,
      };
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error(`API 任务已取消或超时 (${Math.round(timeoutMs / 1000)}s)`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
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
    c.abort();
    this.controllers.delete(jobId);
    return true;
  }

  async shutdown() {
    for (const [, c] of this.controllers) {
      c.abort();
    }
    this.controllers.clear();
  }
}
