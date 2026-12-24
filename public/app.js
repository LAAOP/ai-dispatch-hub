const MODE_DESCRIPTIONS = {
  free_only: '纯免费模式：Antigravity / Codex 只能派活给免费模型或官方赠送余额 > 0 的工具，充值 API 全部锁死。',
  free_first: '免费优先模式：优先派给免费/赠送工具；免费池忙碌、401 或额度耗尽时自动切付费 API 兜底。',
  all_available: '全开并发模式：代码工程派给 Agent 工具，纯文本/分析/翻译/文档自动分流给高速 API 并发。',
  pinned: '指定模式：仅执行主 AI 显式指定目标工具的派活请求。',
};

const AUTH_LABELS = {
  authenticated: ['已登录', 'pill-green'],
  need_login: ['401 需重登', 'pill-red'],
  invalid_key: ['Key 失效', 'pill-red'],
  not_installed: ['未安装 CLI', 'pill-muted'],
  unknown: ['待探测', 'pill-muted'],
};

const STATUS_LABELS = {
  idle: ['空闲可派活', 'pill-green'],
  running: ['正在干活', 'pill-blue'],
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
  running: ['执行中', 'pill-blue'],
  succeeded: ['已交付', 'pill-green'],
  failed: ['失败', 'pill-red'],
  cancelled: ['已叫停', 'pill-muted'],
};

let currentState = null;
let selectedJobId = '';
let callerFilter = 'all';

const $ = (sel) => document.querySelector(sel);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatCallerBadge(caller) {
  const c = String(caller || 'unknown').toLowerCase();
  if (c.includes('antigravity')) return '<span class="pill pill-cyan">Antigravity</span>';
  if (c.includes('codex')) return '<span class="pill pill-purple">Codex</span>';
  if (c.includes('cli')) return '<span class="pill pill-muted">CLI</span>';
  return `<span class="pill pill-muted">${esc(caller || 'test')}</span>`;
}

function formatElapsed(iso) {
  if (!iso) return '0s';
  const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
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

  document.querySelectorAll('#modeGroup .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === hub.mode);
  });
  $('#modeHint').textContent = MODE_DESCRIPTIONS[hub.mode] || '';

  const btnPause = $('#btnPause');
  btnPause.textContent = hub.paused ? '▶ 恢复派活' : '⏸ 紧急暂停';
  btnPause.classList.toggle('btn-danger', hub.paused);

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
        ? [...w.availableModels]
        : w.model
        ? [{ id: w.model, label: w.model, isFree: w.costTier === 'free' }]
        : [];
      if (w.model && !models.some((m) => m.id === w.model)) {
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

      const liveHtml = w.activeTaskInfo
        ? `<div class="live-work-box">
             <div class="live-work-head">
               <span>⚡ ${esc(w.activeTaskInfo.caller || 'AI')} 派发：${esc(w.activeTaskInfo.title)}</span>
               <span class="js-elapsed" data-start="${esc(w.activeTaskInfo.startedAt)}">${formatElapsed(
            w.activeTaskInfo.startedAt
          )}</span>
             </div>
             <div class="live-work-action">▸ ${esc(w.activeTaskInfo.lastAction || '执行中...')}</div>
           </div>`
        : '';

      const warnHtml = (w.warnings || [])
        .map((msg) => `<div class="alert-banner alert-warn">⚠️ ${esc(msg)}</div>`)
        .join('');

      const needLoginActions =
        w.authStatus === 'need_login' && w.loginHint?.command
          ? `<div class="login-helper">
               <button class="btn-mini js-copy-login" data-id="${esc(w.id)}">📋 复制重登命令</button>
               <button class="btn-mini js-open-login" data-id="${esc(w.id)}">💻 打开登录终端</button>
             </div>`
          : '';

      const errHtml = w.lastError
        ? `<div class="alert-banner alert-err">❌ ${esc(w.lastError)}${needLoginActions}</div>`
        : '';

      const today = w.todayStats || { jobs: 0, ok: 0, tokensIn: 0, tokensOut: 0, costCny: 0 };
      const quotaSub = `今日承接 ${today.jobs} 单 (成功 ${today.ok}) · Tokens ${today.tokensIn + today.tokensOut}${
        today.costCny > 0 ? ` · 估算 ¥${today.costCny.toFixed(3)}` : ''
      }`;

      return `
        <article class="${cardCls}" data-worker-id="${esc(w.id)}">
          <div class="card-top">
            <div>
              <div class="worker-title">${esc(w.name)}</div>
              <div class="worker-id">${esc(w.id)} · 并发 ${w.activeJobs}/${w.maxConcurrency}</div>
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

          ${liveHtml}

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
            ${
              ['cooldown', 'quota_exhausted', 'error'].includes(w.status) || w.authStatus === 'need_login'
                ? `<button class="btn-mini js-clear-cd" data-id="${esc(w.id)}">恢复就绪</button>`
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
  if (!sel) return;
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

function filterJobsByCaller(jobs) {
  if (callerFilter === 'all') return jobs;
  return jobs.filter((j) => {
    const c = String(j.caller || '').toLowerCase();
    if (callerFilter === 'antigravity') return c.includes('antigravity');
    if (callerFilter === 'codex') return c.includes('codex');
    return !c.includes('antigravity') && !c.includes('codex');
  });
}

function renderJobs(allJobs) {
  const jobs = filterJobsByCaller(allJobs || []);
  $('#jobCountHint').textContent = `显示 ${jobs.length} / 共 ${(allJobs || []).length} 条派活记录`;
  const list = $('#jobsList');
  if (!jobs.length) {
    list.innerHTML = '<div class="empty-state">暂无匹配的派活记录</div>';
    $('#jobDetail').innerHTML =
      '<div class="empty-state">等待 Antigravity 或 Codex 自动派活，任务状态、改动文件与实时输出将在此直播</div>';
    return;
  }

  if (!selectedJobId || !jobs.some((j) => j.id === selectedJobId)) {
    selectedJobId = jobs[0].id;
  }

  list.innerHTML = jobs
    .map((j) => {
      const [stText, stCls] = JOB_STATUS_LABELS[j.status] || JOB_STATUS_LABELS.queued;
      const isActive = j.id === selectedJobId;
      const receipt = j.deliveryReceipt;
      const filesCount = (j.changedFiles || []).length;
      const verifyTag =
        receipt?.verify && !receipt.verify.skipped
          ? receipt.verify.ok
            ? '<span class="pill pill-green" style="padding:0 5px;font-size:10px">验收 PASS</span>'
            : '<span class="pill pill-red" style="padding:0 5px;font-size:10px">验收 FAIL</span>'
          : '';
      return `
        <div class="job-item ${isActive ? 'active' : ''}" data-job-id="${esc(j.id)}">
          <div class="job-item-title">${j.parentJobId ? '↩ ' : ''}${esc(j.title || j.id)}</div>
          <div class="job-item-route">
            <span>${formatCallerBadge(j.caller)} → <strong>${esc(
        j.assignedWorkerName || j.assignedWorker || '待分配'
      )}</strong></span>
            <span class="pill ${stCls}" style="padding:0 6px;font-size:10.5px">${stText}</span>
          </div>
          <div class="job-item-meta">
            <span>${filesCount > 0 ? `改动 ${filesCount} 文件` : j.taskType} ${verifyTag}</span>
            <span>${new Date(j.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
          </div>
        </div>
      `;
    })
    .join('');

  renderJobDetail(jobs.find((j) => j.id === selectedJobId));
}

function renderJobDetail(job) {
  const box = $('#jobDetail');
  if (!job) return;
  const [stText, stCls] = JOB_STATUS_LABELS[job.status] || JOB_STATUS_LABELS.queued;
  const canCancel = job.status === 'running' || job.status === 'queued';
  const r = job.deliveryReceipt;

  const filesHtml =
    r && Array.isArray(r.changedFiles) && r.changedFiles.length
      ? `<div class="diff-list">
           ${r.changedFiles
             .map(
               (f) => `<div class="diff-row">
                         <span>[${esc(f.status)}] ${esc(f.path)}</span>
                         <span><span class="diff-add">+${f.additions || 0}</span> / <span class="diff-del">-${
                 f.deletions || 0
               }</span></span>
                       </div>`
             )
             .join('')}
         </div>`
      : '<div class="hint">无本地文件改动记录</div>';

  const outOfScopeHtml =
    r && Array.isArray(r.outOfScopeFiles) && r.outOfScopeFiles.length
      ? `<div class="alert-banner alert-warn">⚠️ 越界改动告警（白名单外）：${esc(r.outOfScopeFiles.join(', '))}</div>`
      : '';

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap">
      <div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          ${formatCallerBadge(job.caller)}
          <span style="color:var(--muted)">→</span>
          <strong>${esc(job.assignedWorkerName || job.assignedWorker || '排队中')}</strong>
          <span class="pill ${stCls}">${stText}</span>
          ${job.batchId ? `<span class="pill pill-muted">批次 ${esc(job.batchId)}</span>` : ''}
        </div>
        <div style="font-size:14px;font-weight:700;margin-top:5px">${esc(job.title)}</div>
        <div class="worker-id">${esc(job.id)} · 模式: ${esc(job.mode)} · 模型: ${esc(
    job.modelUsed || job.model || 'auto'
  )} · 目录: ${esc(job.cwd)}</div>
      </div>
      ${canCancel ? `<button class="btn btn-danger js-cancel-job" data-id="${esc(job.id)}">⏹ 紧急叫停</button>` : ''}
    </div>

    ${job.error ? `<div class="alert-banner alert-err">❌ ${esc(job.error)}</div>` : ''}
    ${outOfScopeHtml}

    <div class="receipt-card">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong style="font-size:12.5px">📦 结构化交付回执（供主 AI 验收）</strong>
        <span class="hint">${r ? `耗时 ${r.durationSec}s · 返修 ${r.repairs} 轮 · 估算 ¥${(r.estimatedCostCny || 0).toFixed(4)}` : '执行中...'}</span>
      </div>
      ${
        r?.verify && !r.verify.skipped
          ? `<div class="receipt-stats">自动验收: ${r.verify.ok ? '✅ PASS' : `❌ FAIL (exit=${r.verify.exitCode})`}</div>`
          : ''
      }
      ${filesHtml}
    </div>

    <div>
      <div class="kv-k" style="font-size:11.5px;margin-bottom:4px">实时执行直播流</div>
      <div class="log-box" id="activeLogBox">${esc((job.logs || []).join('\n') || '(等待输出...)')}</div>
    </div>

    ${
      job.resultText
        ? `<div>
            <div class="kv-k" style="font-size:11.5px;margin-bottom:4px">交付产出摘要</div>
            <div class="result-box">${esc(job.resultText)}</div>
          </div>`
        : ''
    }
  `;
  const logBox = $('#activeLogBox');
  if (logBox) logBox.scrollTop = logBox.scrollHeight;
}

// 顶栏交互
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
  const state = await api('/api/mode', { method: 'POST', body: JSON.stringify({ paused: !currentState.hub.paused }) });
  renderAll(state);
});

$('#btnProbe').addEventListener('click', async () => {
  const btn = $('#btnProbe');
  btn.disabled = true;
  btn.textContent = '刷新中...';
  try {
    await api('/api/probe', { method: 'POST', body: JSON.stringify({ verifyAuth: false }) });
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 刷新额度';
  }
});

$('#btnDeepProbe').addEventListener('click', async () => {
  const btn = $('#btnDeepProbe');
  btn.disabled = true;
  btn.textContent = '鉴权中...';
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
    const state = await api('/api/mode', { method: 'POST', body: JSON.stringify({ dailyPaidBudgetCny: Number(val) }) });
    renderAll(state);
  } catch (err) {
    alert(err.message);
  }
});

// 工位卡片交互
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
  const clearBtn = e.target.closest('.js-clear-cd');
  if (clearBtn) {
    await api(`/api/workers/${encodeURIComponent(clearBtn.dataset.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ clearCooldown: true }),
    });
    await api(`/api/workers/${encodeURIComponent(clearBtn.dataset.id)}/probe`, {
      method: 'POST',
      body: JSON.stringify({ verifyAuth: false }),
    });
    return;
  }
  const copyLogin = e.target.closest('.js-copy-login');
  if (copyLogin && currentState) {
    const w = currentState.workers.find((x) => x.id === copyLogin.dataset.id);
    if (w?.loginHint?.command) {
      await navigator.clipboard?.writeText(w.loginHint.command).catch(() => {});
      copyLogin.textContent = '✅ 已复制';
      setTimeout(() => (copyLogin.textContent = '📋 复制重登命令'), 1800);
    }
    return;
  }
  const openLogin = e.target.closest('.js-open-login');
  if (openLogin) {
    try {
      await api(`/api/workers/${encodeURIComponent(openLogin.dataset.id)}/open-login`, { method: 'POST' });
    } catch (err) {
      alert(err.message);
    }
    return;
  }
  const delBtn = e.target.closest('.js-delete-worker');
  if (delBtn && confirm(`确定删除自定义工具 ${delBtn.dataset.id} 吗？`)) {
    await api(`/api/workers/${encodeURIComponent(delBtn.dataset.id)}`, { method: 'DELETE' });
  }
});

// 流水线筛选与交互
$('#callerFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-btn');
  if (!btn) return;
  callerFilter = btn.dataset.caller;
  document.querySelectorAll('#callerFilter .filter-btn').forEach((b) => {
    b.classList.toggle('active', b === btn);
  });
  if (currentState) renderJobs(currentState.jobs);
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

// 弹窗开关
$('#btnAddWorker').addEventListener('click', () => $('#addWorkerModal').classList.remove('hidden'));
$('#btnOpenTestDispatch').addEventListener('click', () => $('#testDispatchModal').classList.remove('hidden'));
document.querySelectorAll('.js-close-modal').forEach((btn) => {
  btn.addEventListener('click', () => $(`#${btn.dataset.modal}`)?.classList.add('hidden'));
});
document.querySelectorAll('.modal').forEach((m) => {
  m.addEventListener('click', (e) => {
    if (e.target === m) m.classList.add('hidden');
  });
});

// 临时测试派活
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
      verifyCmd: $('#inputVerifyCmd').value.trim() || undefined,
      caller: 'manual-test',
    };
    const { job } = await api('/api/jobs', { method: 'POST', body: JSON.stringify(payload) });
    selectedJobId = job.id;
    msg.textContent = `已派发: ${job.id}`;
    $('#inputPrompt').value = '';
    setTimeout(() => {
      $('#testDispatchModal').classList.add('hidden');
      msg.textContent = '';
    }, 450);
  } catch (err) {
    msg.textContent = `失败: ${err.message}`;
  }
});

// 新增工具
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
      $('#addWorkerModal').classList.add('hidden');
      nwMsg.textContent = '';
    }, 450);
  } catch (err) {
    nwMsg.textContent = `接入失败: ${err.message}`;
  }
});

// 每秒更新正在运行工位的耗时秒表
setInterval(() => {
  document.querySelectorAll('.js-elapsed').forEach((el) => {
    if (el.dataset.start) el.textContent = formatElapsed(el.dataset.start);
  });
}, 1000);

// SSE 实时推送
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

api('/api/overview').then(renderAll).catch(() => {});
connectSse();
