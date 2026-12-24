const MODE_DESCRIPTIONS = {
  free_only: '纯免费模式：只派发给永久免费或官方赠送积分/赠送余额 > 0 的工具，所有充值付费 API 已锁死。',
  free_first: '免费优先模式：优先派发给空闲免费/赠送工具；免费池忙碌、401 或额度耗尽时自动切付费 API 兜底。',
  all_available: '全开并发模式：免费工具与收费 API 全解锁，写代码派 Agent，纯文本/分析/翻译优先高速 API 并发。',
  pinned: '指定模式：仅响应显式指定目标 Worker 的任务。',
};

const AUTH_LABELS = {
  authenticated: ['已登录', 'pill-green'],
  need_login: ['需登录', 'pill-red'],
  invalid_key: ['Key 失效', 'pill-red'],
  not_installed: ['未安装 CLI', 'pill-muted'],
  unknown: ['待探测', 'pill-muted'],
};

const STATUS_LABELS = {
  idle: ['空闲可派活', 'pill-green'],
  running: ['正在运行', 'pill-blue'],
  cooldown: ['限流冷却', 'pill-amber'],
  quota_exhausted: ['额度耗尽', 'pill-red'],
  error: ['异常', 'pill-red'],
  offline: ['不可用', 'pill-muted'],
};

const TIER_LABELS = {
  free: ['零积分 / 永久免费', 'pill-cyan'],
  granted: ['官方赠送额度', 'pill-green'],
  paid: ['付费 API / 余额', 'pill-purple'],
};

const JOB_STATUS_LABELS = {
  queued: ['排队中', 'pill-amber'],
  running: ['运行中', 'pill-blue'],
  succeeded: ['已完成', 'pill-green'],
  failed: ['失败', 'pill-red'],
  cancelled: ['已取消', 'pill-muted'],
};

let currentState = null;
let selectedJobId = '';

const $ = (sel) => document.querySelector(sel);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function api(url, opts = {}) {
  const resp = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

function renderAll(state) {
  currentState = state;
  const { hub, todayStats, workers, jobs } = state;

  // 模式按钮
  document.querySelectorAll('#modeGroup .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === hub.mode);
  });
  $('#modeHint').textContent = MODE_DESCRIPTIONS[hub.mode] || '';

  // 暂停按钮
  const btnPause = $('#btnPause');
  btnPause.textContent = hub.paused ? '▶ 恢复派活' : '⏸ 暂停派活';
  btnPause.classList.toggle('btn-danger', hub.paused);

  // 指标卡
  const readyWorkers = workers.filter(
    (w) => w.enabled && !w.lockedByMode && w.authStatus === 'authenticated' && ['idle', 'running'].includes(w.status)
  ).length;
  const runningJobs = workers.reduce((sum, w) => sum + (w.activeJobs || 0), 0);
  $('#metricWorkers').textContent = `${readyWorkers} / ${workers.length}`;
  $('#metricRunning').textContent = `${runningJobs} / ${hub.queueLength}`;
  $('#metricJobs').textContent = `${todayStats.succeededJobs || 0} / ${todayStats.totalJobs || 0}`;
  $('#metricBudget').textContent = `¥${(todayStats.estimatedPaidCny || 0).toFixed(2)} / ¥${hub.dailyPaidBudgetCny}`;
  $('#metricLocks').textContent = `${(hub.activeLocks || []).length} 个目录锁定`;

  renderWorkers(workers);
  renderTargetOptions(workers);
  renderJobs(jobs);
}

function renderWorkers(workers) {
  const grid = $('#workersGrid');
  grid.innerHTML = workers
    .map((w) => {
      const [authText, authCls] = AUTH_LABELS[w.authStatus] || AUTH_LABELS.unknown;
      const [stText, stCls] = STATUS_LABELS[w.status] || STATUS_LABELS.offline;
      const [tierText, tierCls] = TIER_LABELS[w.effectiveCostTier || w.costTier] || TIER_LABELS.paid;
      const cardCls = [
        'worker-card',
        w.status === 'running' ? 'is-running' : '',
        w.lockedByMode ? 'is-locked' : '',
        !w.enabled ? 'is-disabled' : '',
      ]
        .filter(Boolean)
        .join(' ');

      const models = Array.isArray(w.availableModels) && w.availableModels.length
        ? w.availableModels
        : w.model
        ? [{ id: w.model, label: w.model, isFree: w.costTier === 'free' }]
        : [];
      const hasCurrent = models.some((m) => m.id === w.model);
      if (w.model && !hasCurrent) {
        models.unshift({ id: w.model, label: w.model, isFree: false });
      }

      const modelOptions = models
        .map(
          (m) =>
            `<option value="${esc(m.id)}" ${m.id === w.model ? 'selected' : ''}>${m.isFree ? '🆓 ' : ''}${esc(
              m.label || m.id
            )}</option>`
        )
        .join('');

      const warnHtml = (w.warnings || [])
        .map((msg) => `<div class="alert-banner alert-warn">⚠️ ${esc(msg)}</div>`)
        .join('');
      const errHtml = w.lastError ? `<div class="alert-banner alert-err">❌ ${esc(w.lastError)}</div>` : '';

      const today = w.todayStats || { jobs: 0, ok: 0, tokensIn: 0, tokensOut: 0, costCny: 0 };
      const quotaSub = `今日派活 ${today.jobs} 次 (成功 ${today.ok}) · Tokens ${today.tokensIn + today.tokensOut}${
        today.costCny > 0 ? ` · 估算 ¥${today.costCny.toFixed(3)}` : ''
      }`;

      return `
        <article class="${cardCls}" data-worker-id="${esc(w.id)}">
          <div class="card-top">
            <div>
              <div class="worker-title">${esc(w.name)}</div>
              <div class="worker-id">${esc(w.id)} · ${esc(w.adapter)} · 并发 ${w.activeJobs}/${w.maxConcurrency}</div>
            </div>
            <label style="display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;color:var(--muted)">
              <input type="checkbox" class="js-toggle-worker" data-id="${esc(w.id)}" ${w.enabled ? 'checked' : ''} />
              启用
            </label>
          </div>

          <div class="badges">
            <span class="pill ${authCls}">🔑 ${authText}</span>
            <span class="pill ${stCls}">● ${stText}</span>
            <span class="pill ${tierCls}">${tierText}</span>
            ${w.lockedByMode ? '<span class="pill pill-amber">🔒 纯免费模式锁定</span>' : ''}
          </div>

          <div class="kv-grid">
            <span class="kv-k">当前模型</span>
            <div>
              ${
                models.length
                  ? `<select class="model-select js-model-select" data-id="${esc(w.id)}">${modelOptions}</select>`
                  : `<span class="worker-id">${esc(w.model || 'default')}</span>`
              }
            </div>
            <span class="kv-k">擅长能力</span>
            <span style="font-size:12px;color:var(--muted)">${esc((w.capabilities || []).join(' / '))}</span>
          </div>

          <div class="quota-box">
            <div class="quota-main">${esc(w.quota?.label || '待探测')}</div>
            <div class="quota-sub">${esc(quotaSub)}</div>
          </div>

          ${warnHtml}
          ${errHtml}

          <div class="card-actions">
            <button class="btn-mini js-probe-one" data-id="${esc(w.id)}">🔄 探活</button>
            <button class="btn-mini js-dispatch-to" data-id="${esc(w.id)}">⚡ 派活给它</button>
            ${
              ['cooldown', 'quota_exhausted', 'error'].includes(w.status)
                ? `<button class="btn-mini js-clear-cd" data-id="${esc(w.id)}">解除熔断</button>`
                : ''
            }
            ${
              w.isCustom
                ? `<button class="btn-mini btn-danger js-delete-worker" data-id="${esc(w.id)}">删除</button>`
                : ''
            }
          </div>
        </article>
      `;
    })
    .join('');
}

function renderTargetOptions(workers) {
  const sel = $('#inputTargetWorker');
  const prev = sel.value;
  sel.innerHTML =
    `<option value="">自动按当前模式路由</option>` +
    workers
      .map(
        (w) =>
          `<option value="${esc(w.id)}" ${w.id === prev ? 'selected' : ''}>${esc(w.name)} (${esc(w.status)})</option>`
      )
      .join('');
}

function renderJobs(jobs) {
  $('#jobCountHint').textContent = `最近 ${jobs.length} 条记录`;
  const list = $('#jobsList');
  if (!jobs.length) {
    list.innerHTML = '<div class="empty-state" style="padding:24px">暂无派活记录</div>';
    $('#jobDetail').innerHTML = '<div class="empty-state">派发第一个任务后，这里会实时展示流式日志与结果</div>';
    return;
  }

  if (!selectedJobId || !jobs.some((j) => j.id === selectedJobId)) {
    selectedJobId = jobs[0].id;
  }

  list.innerHTML = jobs
    .map((j) => {
      const [stText, stCls] = JOB_STATUS_LABELS[j.status] || JOB_STATUS_LABELS.queued;
      const isActive = j.id === selectedJobId;
      return `
        <div class="job-item ${isActive ? 'active' : ''}" data-job-id="${esc(j.id)}">
          <div class="job-item-title">${esc(j.title || j.id)}</div>
          <div class="job-item-meta">
            <span class="pill ${stCls}" style="padding:0 6px;font-size:10.5px">${stText}</span>
            <span>${esc(j.assignedWorkerName || j.assignedWorker || '待分配')}</span>
          </div>
          <div class="job-item-meta">
            <span>来源: ${esc(j.caller || 'web')}</span>
            <span>${new Date(j.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
          </div>
        </div>
      `;
    })
    .join('');

  const detailJob = jobs.find((j) => j.id === selectedJobId);
  renderJobDetail(detailJob);
}

function renderJobDetail(job) {
  const box = $('#jobDetail');
  if (!job) return;
  const [stText, stCls] = JOB_STATUS_LABELS[job.status] || JOB_STATUS_LABELS.queued;
  const canCancel = job.status === 'running' || job.status === 'queued';

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <div>
        <strong style="font-size:13.5px">${esc(job.title)}</strong>
        <div class="worker-id">${esc(job.id)} · 模式: ${esc(job.mode)} · 类型: ${esc(job.taskType)} · 模型: ${esc(
    job.modelUsed || job.model || 'auto'
  )}</div>
      </div>
      <div style="display:flex;gap:6px;align-items:center">
        <span class="pill ${stCls}">${stText}</span>
        ${canCancel ? `<button class="btn-mini btn-danger js-cancel-job" data-id="${esc(job.id)}">⏹ 中止任务</button>` : ''}
      </div>
    </div>

    <div class="worker-id">工作目录: ${esc(job.cwd)} | 返修轮次: ${job.repairs || 0} | 估算费用: ¥${(
    job.estimatedCostCny || 0
  ).toFixed(4)}</div>

    ${job.error ? `<div class="alert-banner alert-err">❌ ${esc(job.error)}</div>` : ''}

    <div>
      <div class="kv-k" style="font-size:11.5px;margin-bottom:4px">实时日志流</div>
      <div class="log-box" id="activeLogBox">${esc((job.logs || []).join('\n') || '(等待输出...)')}</div>
    </div>

    ${
      job.resultText
        ? `<div>
            <div class="kv-k" style="font-size:11.5px;margin-bottom:4px">交付产出</div>
            <div class="result-box">${esc(job.resultText)}</div>
          </div>`
        : ''
    }
  `;
  const logBox = $('#activeLogBox');
  if (logBox) logBox.scrollTop = logBox.scrollHeight;
}

// 事件委托与交互绑定
$('#modeGroup').addEventListener('click', async (e) => {
  const btn = e.target.closest('.mode-btn');
  if (!btn) return;
  try {
    const state = await api('/api/mode', { method: 'POST', body: JSON.stringify({ mode: btn.dataset.mode }) });
    renderAll(state);
  } catch (err) {
    alert(`切换模式失败: ${err.message}`);
  }
});

$('#btnPause').addEventListener('click', async () => {
  if (!currentState) return;
  const next = !currentState.hub.paused;
  const state = await api('/api/mode', { method: 'POST', body: JSON.stringify({ paused: next }) });
  renderAll(state);
});

$('#btnProbe').addEventListener('click', async () => {
  const btn = $('#btnProbe');
  btn.disabled = true;
  btn.textContent = '探活中...';
  try {
    await api('/api/probe', { method: 'POST', body: JSON.stringify({ verifyAuth: false }) });
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 刷新状态';
  }
});

$('#btnDeepProbe').addEventListener('click', async () => {
  const btn = $('#btnDeepProbe');
  btn.disabled = true;
  btn.textContent = '校验中...';
  try {
    await api('/api/probe', { method: 'POST', body: JSON.stringify({ verifyAuth: true }) });
  } finally {
    btn.disabled = false;
    btn.textContent = '🩺 深度鉴权';
  }
});

$('#btnEditBudget').addEventListener('click', async () => {
  const cur = currentState?.hub?.dailyPaidBudgetCny ?? 20;
  const val = prompt('设置每日付费 API 预算上限（人民币元，填 0 表示不限制）：', String(cur));
  if (val === null) return;
  try {
    const state = await api('/api/mode', {
      method: 'POST',
      body: JSON.stringify({ dailyPaidBudgetCny: Number(val) }),
    });
    renderAll(state);
  } catch (err) {
    alert(err.message);
  }
});

$('#workersGrid').addEventListener('change', async (e) => {
  const toggle = e.target.closest('.js-toggle-worker');
  if (toggle) {
    await api(`/api/workers/${encodeURIComponent(toggle.dataset.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: toggle.checked }),
    });
    return;
  }
  const sel = e.target.closest('.js-model-select');
  if (sel) {
    await api(`/api/workers/${encodeURIComponent(sel.dataset.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ model: sel.value }),
    });
  }
});

$('#workersGrid').addEventListener('click', async (e) => {
  const probeBtn = e.target.closest('.js-probe-one');
  if (probeBtn) {
    probeBtn.disabled = true;
    try {
      await api(`/api/workers/${encodeURIComponent(probeBtn.dataset.id)}/probe`, {
        method: 'POST',
        body: JSON.stringify({ verifyAuth: false }),
      });
    } finally {
      probeBtn.disabled = false;
    }
    return;
  }
  const dispatchBtn = e.target.closest('.js-dispatch-to');
  if (dispatchBtn) {
    $('#inputTargetWorker').value = dispatchBtn.dataset.id;
    $('#inputPrompt').focus();
    return;
  }
  const clearBtn = e.target.closest('.js-clear-cd');
  if (clearBtn) {
    await api(`/api/workers/${encodeURIComponent(clearBtn.dataset.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ clearCooldown: true }),
    });
    return;
  }
  const delBtn = e.target.closest('.js-delete-worker');
  if (delBtn && confirm(`确定删除自定义工具 ${delBtn.dataset.id} 吗？`)) {
    await api(`/api/workers/${encodeURIComponent(delBtn.dataset.id)}`, { method: 'DELETE' });
  }
});

$('#jobsList').addEventListener('click', (e) => {
  const item = e.target.closest('.job-item');
  if (!item) return;
  selectedJobId = item.dataset.jobId;
  if (currentState) renderJobs(currentState.jobs);
});

$('#jobDetail').addEventListener('click', async (e) => {
  const cancelBtn = e.target.closest('.js-cancel-job');
  if (!cancelBtn) return;
  await api(`/api/jobs/${encodeURIComponent(cancelBtn.dataset.id)}/cancel`, { method: 'POST' });
});

$('#dispatchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#dispatchMsg');
  msg.textContent = '派发中...';
  try {
    const payload = {
      prompt: $('#inputPrompt').value.trim(),
      cwd: $('#inputCwd').value.trim() || undefined,
      taskType: $('#inputTaskType').value,
      targetWorker: $('#inputTargetWorker').value || undefined,
      mode: $('#inputModeOverride').value || undefined,
      verifyCmd: $('#inputVerifyCmd').value.trim() || undefined,
      maxRepairs: Number($('#inputMaxRepairs').value || 0),
      outputFile: $('#inputOutputFile').value.trim() || undefined,
      caller: 'web-dashboard',
    };
    const { job } = await api('/api/jobs', { method: 'POST', body: JSON.stringify(payload) });
    selectedJobId = job.id;
    msg.textContent = `已派发: ${job.id} (${job.status})`;
    $('#inputPrompt').value = '';
  } catch (err) {
    msg.textContent = `派发失败: ${err.message}`;
  }
});

// 新增 Worker 弹窗
const modal = $('#addWorkerModal');
$('#btnAddWorker').addEventListener('click', () => modal.classList.remove('hidden'));
$('#btnCloseModal').addEventListener('click', () => modal.classList.add('hidden'));
modal.addEventListener('click', (e) => {
  if (e.target === modal) modal.classList.add('hidden');
});

$('#addWorkerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const nwMsg = $('#nwMsg');
  nwMsg.textContent = '正在接入并探活...';
  try {
    await api('/api/workers', {
      method: 'POST',
      body: JSON.stringify({
        id: $('#nwId').value.trim(),
        name: $('#nwName').value.trim(),
        adapter: 'openai-api',
        costTier: $('#nwCostTier').value,
        model: $('#nwModel').value.trim(),
        baseUrl: $('#nwBaseUrl').value.trim(),
        apiKeyEnv: $('#nwApiKeyEnv').value.trim(),
        apiKey: $('#nwApiKey').value.trim(),
        maxConcurrency: Number($('#nwConc').value || 2),
        priority: Number($('#nwPriority').value || 65),
        capabilities: ['text', 'doc', 'translate', 'analyze', 'code-snippet'],
      }),
    });
    nwMsg.textContent = '接入成功！';
    $('#addWorkerForm').reset();
    setTimeout(() => {
      modal.classList.add('hidden');
      nwMsg.textContent = '';
    }, 500);
  } catch (err) {
    nwMsg.textContent = `接入失败: ${err.message}`;
  }
});

// 启动 SSE 实时连接
function connectSse() {
  const badge = $('#sseBadge');
  const es = new EventSource('/api/events');

  es.onopen = () => {
    badge.textContent = '● 实时同步';
    badge.className = 'pill pill-green';
  };

  es.onerror = () => {
    badge.textContent = '● 重连中...';
    badge.className = 'pill pill-amber';
  };

  const handleStateEvent = (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.state) renderAll(data.state);
    } catch {
      // ignore
    }
  };

  [
    'init',
    'state_update',
    'mode_changed',
    'pause_changed',
    'budget_changed',
    'worker_probed',
    'workers_probed',
    'worker_updated',
    'worker_added',
    'worker_removed',
    'worker_status',
    'job_queued',
    'job_started',
    'job_finished',
    'job_failed',
    'job_cancelled',
    'job_failover',
    'job_updated',
  ].forEach((ev) => es.addEventListener(ev, handleStateEvent));

  es.addEventListener('job_log', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (currentState && data.jobId === selectedJobId) {
        const job = currentState.jobs.find((j) => j.id === data.jobId);
        if (job) {
          job.logs = [...(job.logs || []), data.line].slice(-200);
          const logBox = $('#activeLogBox');
          if (logBox) {
            logBox.textContent = job.logs.join('\n');
            logBox.scrollTop = logBox.scrollHeight;
          }
        }
      }
    } catch {
      // ignore
    }
  });
}

// 首屏加载 + SSE 监听
api('/api/overview').then(renderAll).catch(() => {});
connectSse();
