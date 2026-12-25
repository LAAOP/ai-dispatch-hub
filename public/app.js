import { renderWorkerDeskScene, renderWorkerMiniAvatar } from './avatar.js';

const MODE_DESCRIPTIONS = {
  free_only: '纯免费模式：只用免费/赠送工位，付费已锁 · 悬停查看详情',
  free_first: '免费优先：免费忙/401 自动切付费 · 悬停查看详情',
  all_available: '全开并发：按能力并发派活 · 悬停查看详情',
  pinned: '指定模式：仅响应显式指定工位 · 悬停查看详情',
};

const AUTH_LABELS = {
  authenticated: ['已登录', 'pill-green'],
  need_login: ['401 需重登', 'pill-red'],
  invalid_key: ['Key 失效', 'pill-red'],
  not_installed: ['未安装 CLI', 'pill-muted'],
  unknown: ['待探测', 'pill-muted'],
};

const STATUS_LABELS = {
  idle: ['待命', 'pill-green'],
  running: ['干活中', 'pill-blue'],
  cooldown: ['冷却中', 'pill-amber'],
  quota_exhausted: ['额度空', 'pill-red'],
  error: ['异常', 'pill-red'],
  offline: ['离线', 'pill-muted'],
};

const TIER_LABELS = {
  free: ['永久免费', 'pill-cyan'],
  granted: ['官方赠送', 'pill-green'],
  paid: ['付费余额', 'pill-purple'],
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
let statusFilter = 'all';
let activeDetailTab = 'summary'; // summary | logs | prompt

// 悬停详情浮层状态
let hoveredWorkerId = '';
let popoverHideTimer = null;
let lastAnchorRect = null;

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

function formatTokens(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function rateClass(rate) {
  if (rate === null || rate === undefined) return 'pill-muted';
  if (rate >= 90) return 'pill-green';
  if (rate >= 70) return 'pill-amber';
  return 'pill-red';
}

function rateBarClass(rate) {
  if (rate === null || rate === undefined) return 'rate-high';
  if (rate >= 90) return 'rate-high';
  if (rate >= 70) return 'rate-mid';
  return 'rate-low';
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
  const { hub, todayStats, totalStats, workers, jobs } = state;

  document.querySelectorAll('#modeGroup .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === hub.mode);
  });
  $('#modeHint').textContent = MODE_DESCRIPTIONS[hub.mode] || '悬停任意工位查看完整详情';

  const btnPause = $('#btnPause');
  btnPause.textContent = hub.paused ? '▶ 恢复派活' : '⏸ 紧急暂停';
  btnPause.classList.toggle('btn-danger', hub.paused);

  const readyWorkers = workers.filter(
    (w) => w.enabled && !w.lockedByMode && w.authStatus === 'authenticated' && ['idle', 'running'].includes(w.status)
  ).length;
  const runningJobs = workers.reduce((sum, w) => sum + (w.activeJobs || 0), 0);

  const todayTotal = todayStats?.totalJobs || 0;
  const todayOk = todayStats?.succeededJobs || 0;
  const todayRate = todayTotal > 0 ? `${((todayOk / todayTotal) * 100).toFixed(0)}%` : '—';

  const allTotal = totalStats?.totalJobs || 0;
  const allOk = totalStats?.succeededJobs || 0;
  const allRate = allTotal > 0 ? `${((allOk / allTotal) * 100).toFixed(1)}%` : '—';

  $('#metricWorkers').textContent = `${readyWorkers} / ${workers.length}`;
  $('#metricRunning').textContent = `${runningJobs} / ${hub.queueLength}`;
  $('#metricJobs').textContent = `${todayOk}/${todayTotal} · ${todayRate}`;
  $('#metricBudget').textContent = `¥${(todayStats?.estimatedPaidCny || 0).toFixed(2)} / ¥${hub.dailyPaidBudgetCny}`;
  $('#metricTotalRate').textContent = `${allTotal} 单 · ${allRate}`;
  $('#officeCountPill').textContent = `${readyWorkers}/${workers.length} 在岗`;

  renderWorkersList(workers);
  renderTargetOptions(workers);
  renderJobs(jobs);

  // 若悬停详情浮层正开着，同步刷新内容
  if (hoveredWorkerId && lastAnchorRect) {
    const activeW = workers.find((x) => x.id === hoveredWorkerId);
    if (activeW) renderWorkerPopover(activeW, lastAnchorRect);
  }
}

/**
 * 右侧栏位：条目化紧凑工位列表
 */
function renderWorkersList(workers) {
  const container = $('#workersGrid');
  container.innerHTML = workers
    .map((w) => {
      const [stText, stCls] = STATUS_LABELS[w.status] || STATUS_LABELS.offline;
      const [tierText, tierCls] = TIER_LABELS[w.effectiveCostTier || w.costTier] || TIER_LABELS.paid;
      const needsReconnect =
        w.enabled &&
        (w.status === 'error' ||
          w.authStatus === 'need_login' ||
          w.authStatus === 'invalid_key' ||
          (w.adapter === 'workbuddy-acp' && w.connectionState === 'disconnected'));

      const rowCls = [
        'worker-row',
        w.status === 'running' ? 'is-running' : '',
        needsReconnect ? 'is-error' : '',
        w.lockedByMode ? 'is-locked' : '',
        !w.enabled ? 'is-disabled' : '',
        w.id === hoveredWorkerId ? 'is-hovered' : '',
      ]
        .filter(Boolean)
        .join(' ');

      const today = w.todayStats || { jobs: 0, ok: 0, fail: 0, successRate: null, tokensIn: 0, tokensOut: 0, costCny: 0 };
      const total = w.totalStats || { jobs: 0, ok: 0, fail: 0, successRate: null, tokensIn: 0, tokensOut: 0, costCny: 0 };
      const todayRateLabel = today.successRate !== null ? `${today.successRate}%` : '—';
      const totalRateLabel = total.successRate !== null ? `${total.successRate}%` : '—';
      const totalTokens = formatTokens((total.tokensIn || 0) + (total.tokensOut || 0));

      const quickAction = needsReconnect
        ? `<div class="row-quick-bar">
             <button class="btn-mini btn-reconnect js-reconnect-one" data-id="${esc(w.id)}">🔌 一键重连</button>
             ${
               w.authStatus === 'need_login' && w.loginHint?.command
                 ? `<button class="btn-mini js-open-login" data-id="${esc(w.id)}">💻 去登录</button>`
                 : ''
             }
           </div>`
        : w.activeTaskInfo
        ? `<div class="live-work-box" style="margin-top:2px;padding:4px 7px">
             <div class="live-work-head" style="font-size:11px">
               <span>⚡ ${esc(w.activeTaskInfo.title.slice(0, 16))}</span>
               <span class="js-elapsed" data-start="${esc(w.activeTaskInfo.startedAt)}">${formatElapsed(
            w.activeTaskInfo.startedAt
          )}</span>
             </div>
           </div>`
        : '';

      return `
        <article class="${rowCls}" data-worker-id="${esc(w.id)}" tabindex="0">
          ${renderWorkerMiniAvatar(w)}
          <div class="row-main">
            <div class="row-top">
              <div class="row-name" title="${esc(w.name)}">${esc(w.name)}</div>
              <span class="pill ${stCls}" style="padding:1px 6px;font-size:10.5px">${
        w.lockedByMode ? '🔒 锁' : `● ${stText}`
      }</span>
            </div>

            <div class="row-sub">
              <span class="row-model" title="${esc(w.model || 'default')}">${esc(w.model || 'default')}</span>
              <span class="pill ${tierCls}" style="padding:0 5px;font-size:10px">${tierText}</span>
            </div>

            <div class="row-quota-line" title="${esc(w.quota?.label || '')}">${esc(w.quota?.label || '待探测')}</div>

            <div class="rate-bar-track">
              <div class="rate-bar-fill ${rateBarClass(total.successRate)}" style="width:${
        total.successRate ?? 100
      }%;opacity:${total.jobs > 0 ? 1 : 0.18}"></div>
            </div>

            <div class="row-rate-line">
              <span>总 ${total.jobs} 单 (${total.ok}✓/${total.fail}✗) · Tok ${totalTokens}</span>
              <strong style="color:${
                total.successRate === null
                  ? 'var(--muted)'
                  : total.successRate >= 90
                  ? '#34d399'
                  : total.successRate >= 70
                  ? '#fbbf24'
                  : '#f87171'
              }" title="今日成功率 ${todayRateLabel} / 总成功率 ${totalRateLabel}">成功率 ${totalRateLabel}</strong>
            </div>

            ${quickAction}
          </div>
        </article>
      `;
    })
    .join('');
}

/**
 * 悬停详情浮层：在条目正左侧展开完整工位剧场、模型下拉、今日/总成功率与操作按钮
 */
function renderWorkerPopover(w, anchorRect) {
  const pop = $('#workerPopover');
  const [authText, authCls] = AUTH_LABELS[w.authStatus] || AUTH_LABELS.unknown;
  const [stText, stCls] = STATUS_LABELS[w.status] || STATUS_LABELS.offline;
  const [tierText, tierCls] = TIER_LABELS[w.effectiveCostTier || w.costTier] || TIER_LABELS.paid;

  const needsReconnect =
    w.enabled &&
    (w.status === 'error' ||
      w.authStatus === 'need_login' ||
      w.authStatus === 'invalid_key' ||
      (w.adapter === 'workbuddy-acp' && w.connectionState === 'disconnected'));

  const models =
    Array.isArray(w.availableModels) && w.availableModels.length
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

  const today = w.todayStats || { jobs: 0, ok: 0, fail: 0, successRate: null, tokensIn: 0, tokensOut: 0, costCny: 0 };
  const total = w.totalStats || { jobs: 0, ok: 0, fail: 0, successRate: null, tokensIn: 0, tokensOut: 0, costCny: 0 };
  const todayTokens = formatTokens((today.tokensIn || 0) + (today.tokensOut || 0));
  const totalTokens = formatTokens((total.tokensIn || 0) + (total.tokensOut || 0));
  const todayRateLabel = today.successRate !== null ? `${today.successRate}%` : '—';
  const totalRateLabel = total.successRate !== null ? `${total.successRate}%` : '—';
  const costText =
    w.effectiveCostTier === 'free' || w.effectiveCostTier === 'granted'
      ? '免费/赠送 ¥0'
      : total.costCny > 0
      ? `估算 ¥${total.costCny.toFixed(3)}`
      : '估算 ¥0.00';

  const connBadge =
    w.adapter === 'workbuddy-acp'
      ? w.connectionState === 'connected'
        ? '<span class="pill pill-green">🔗 ACP 常驻在线</span>'
        : w.connectionState === 'reconnecting'
        ? '<span class="pill pill-blue">🔄 重连中</span>'
        : '<span class="pill pill-amber">🔌 ACP 未连接</span>'
      : '';

  const warnHtml = (w.warnings || [])
    .map((msg) => `<div class="alert-banner alert-warn">⚠️ ${esc(msg)}</div>`)
    .join('');

  const needLoginActions =
    w.authStatus === 'need_login' && w.loginHint?.command
      ? `<div class="login-helper">
           <button class="btn-mini js-copy-login" data-id="${esc(w.id)}">📋 复制重登命令</button>
           <button class="btn-mini js-open-login" data-id="${esc(w.id)}">💻 打开登录终端</button>
           <button class="btn-mini btn-reconnect js-reconnect-one" data-id="${esc(w.id)}">🔌 登完一键重连</button>
         </div>`
      : '';

  const errHtml = w.lastError
    ? `<div class="alert-banner alert-err">❌ ${esc(w.lastError)}${needLoginActions}</div>`
    : '';

  const liveHtml = w.activeTaskInfo
    ? `<div class="live-work-box">
         <div class="live-work-head">
           <span>⚡ ${esc(w.activeTaskInfo.caller || 'AI')} 派单：${esc(w.activeTaskInfo.title)}</span>
           <span class="js-elapsed" data-start="${esc(w.activeTaskInfo.startedAt)}">${formatElapsed(
        w.activeTaskInfo.startedAt
      )}</span>
         </div>
         <div class="live-work-action">▸ ${esc(w.activeTaskInfo.lastAction || '执行中...')}</div>
       </div>`
    : '';

  pop.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
      <div>
        <div style="font-size:15px;font-weight:700">${esc(w.name)}</div>
        <div class="worker-id">${esc(w.id)} · ${esc(w.adapter)} · 并发 ${w.activeJobs}/${w.maxConcurrency}</div>
      </div>
      <label style="display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;color:var(--muted)">
        <input type="checkbox" class="js-toggle-worker" data-id="${esc(w.id)}" ${w.enabled ? 'checked' : ''} />
        启用
      </label>
    </div>

    ${renderWorkerDeskScene(w, esc)}

    <div class="badges">
      <span class="pill ${authCls}">🔑 ${authText}</span>
      <span class="pill ${stCls}">● ${stText}</span>
      <span class="pill ${tierCls}">${tierText}</span>
      ${connBadge}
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
      <span style="font-size:11.5px;color:var(--muted)">${esc((w.capabilities || []).join(' / '))}</span>
    </div>

    <div class="quota-box">
      <div class="quota-main">${esc(w.quota?.label || '待探测')}</div>
      <div class="stats-rows">
        <div class="stat-line">
          <span>今日：<strong>${today.jobs} 单</strong> (${today.ok}✓ / ${today.fail}✗) · Tok <strong>${todayTokens}</strong></span>
          <span class="pill ${rateClass(today.successRate)}" style="padding:0 6px;font-size:10.5px">今日 ${todayRateLabel}</span>
        </div>
        <div class="rate-bar-track">
          <div class="rate-bar-fill ${rateBarClass(total.successRate)}" style="width:${
    total.successRate ?? 100
  }%;opacity:${total.jobs > 0 ? 1 : 0.2}"></div>
        </div>
        <div class="stat-line">
          <span>总计：<strong>${total.jobs} 单</strong> (${total.ok}✓ / ${total.fail}✗) · Tok ${totalTokens} · ${costText}</span>
          <span class="pill ${rateClass(total.successRate)}" style="padding:0 6px;font-size:10.5px">总成功率 ${totalRateLabel}</span>
        </div>
      </div>
    </div>

    ${warnHtml}
    ${errHtml}

    <div class="card-actions">
      ${
        needsReconnect || w.adapter === 'workbuddy-acp'
          ? `<button class="btn-mini ${needsReconnect ? 'btn-reconnect' : ''} js-reconnect-one" data-id="${esc(
              w.id
            )}">🔌 一键重连</button>`
          : ''
      }
      <button class="btn-mini js-probe-one" data-id="${esc(w.id)}">🔄 刷新探测</button>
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
  `;

  pop.classList.remove('hidden');

  // 精准定位在条目正左侧，自动防出屏
  const popRect = pop.getBoundingClientRect();
  const margin = 12;
  let left = anchorRect.left - popRect.width - 10;
  if (left < margin) {
    // 窄屏时改为锚定条目下方
    left = Math.max(margin, Math.min(window.innerWidth - popRect.width - margin, anchorRect.left));
  }
  let top = anchorRect.top - 12;
  if (top + popRect.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - popRect.height - margin);
  }
  if (top < margin) top = margin;

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function scheduleHidePopover() {
  clearTimeout(popoverHideTimer);
  popoverHideTimer = setTimeout(() => {
    hoveredWorkerId = '';
    lastAnchorRect = null;
    $('#workerPopover').classList.add('hidden');
    document.querySelectorAll('.worker-row.is-hovered').forEach((el) => el.classList.remove('is-hovered'));
  }, 180);
}

function cancelHidePopover() {
  clearTimeout(popoverHideTimer);
}

function showPopoverForRow(rowEl) {
  if (!rowEl || !currentState) return;
  const id = rowEl.dataset.workerId;
  const worker = currentState.workers.find((x) => x.id === id);
  if (!worker) return;
  cancelHidePopover();
  hoveredWorkerId = id;
  lastAnchorRect = rowEl.getBoundingClientRect();
  document.querySelectorAll('.worker-row.is-hovered').forEach((el) => el.classList.remove('is-hovered'));
  rowEl.classList.add('is-hovered');
  renderWorkerPopover(worker, lastAnchorRect);
}

// 右侧条目悬停 / 聚焦弹出详情浮层
$('#workersGrid').addEventListener('mouseover', (e) => {
  const row = e.target.closest('.worker-row');
  if (row && row.dataset.workerId !== hoveredWorkerId) {
    showPopoverForRow(row);
  } else if (row) {
    cancelHidePopover();
  }
});

$('#workersGrid').addEventListener('mouseleave', () => {
  scheduleHidePopover();
});

$('#workersGrid').addEventListener('focusin', (e) => {
  const row = e.target.closest('.worker-row');
  if (row) showPopoverForRow(row);
});

$('#workerPopover').addEventListener('mouseenter', cancelHidePopover);
$('#workerPopover').addEventListener('mouseleave', scheduleHidePopover);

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

function filterJobs(jobs) {
  return (jobs || []).filter((j) => {
    const c = String(j.caller || '').toLowerCase();
    const callerOk =
      callerFilter === 'all' ||
      (callerFilter === 'antigravity' && c.includes('antigravity')) ||
      (callerFilter === 'codex' && c.includes('codex')) ||
      (callerFilter === 'other' && !c.includes('antigravity') && !c.includes('codex'));
    if (!callerOk) return false;

    if (statusFilter === 'all') return true;
    if (statusFilter === 'active') return j.status === 'running' || j.status === 'queued';
    return j.status === statusFilter;
  });
}

function renderJobs(allJobs) {
  const jobs = filterJobs(allJobs);
  $('#jobCountHint').textContent = `显示 ${jobs.length} / 共 ${(allJobs || []).length} 条`;
  const list = $('#jobsList');
  if (!jobs.length) {
    list.innerHTML = '<div class="empty-state">当前筛选条件下暂无派活工单</div>';
    $('#jobDetail').innerHTML =
      '<div class="empty-state">等待 Antigravity 或 Codex 自动派活，工单进展与交付战果将在此直播</div>';
    return;
  }

  if (!selectedJobId || !jobs.some((j) => j.id === selectedJobId)) {
    selectedJobId = jobs[0].id;
  }

  list.innerHTML = jobs
    .map((j) => {
      const [stText, stCls] = JOB_STATUS_LABELS[j.status] || JOB_STATUS_LABELS.queued;
      const isActive = j.id === selectedJobId;
      const r = j.deliveryReceipt;
      const filesCount = (j.changedFiles || []).length;
      const durationTag = r ? `${r.durationSec}s` : j.status === 'running' ? formatElapsed(j.startedAt) : '';
      const verifyTag =
        r?.verify && !r.verify.skipped
          ? r.verify.ok
            ? '<span class="pill pill-green" style="padding:0 5px;font-size:10px">验收 PASS</span>'
            : '<span class="pill pill-red" style="padding:0 5px;font-size:10px">验收 FAIL</span>'
          : '';
      return `
        <div class="job-item st-${esc(j.status)} ${isActive ? 'active' : ''}" data-job-id="${esc(j.id)}">
          <div class="job-item-title">${j.parentJobId ? '↩ ' : ''}${esc(j.title || j.id)}</div>
          <div class="job-item-route">
            <span>${formatCallerBadge(j.caller)} → <strong>${esc(
        j.assignedWorkerName || j.assignedWorker || '排队分配中'
      )}</strong></span>
            <span class="pill ${stCls}" style="padding:0 6px;font-size:10px">${stText}</span>
          </div>
          <div class="job-item-meta">
            <span>${filesCount > 0 ? `改动 ${filesCount} 文件` : esc(j.taskType)} ${durationTag ? `· ⏱ ${durationTag}` : ''} ${verifyTag}</span>
            <span>${new Date(j.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
          </div>
        </div>
      `;
    })
    .join('');

  renderJobDetail(jobs.find((j) => j.id === selectedJobId));
}

function classifyLogLine(line) {
  if (/\[tool\]|执行工具/i.test(line)) return 'is-tool';
  if (/\[ERROR|FAIL|❌/i.test(line)) return 'is-err';
  if (/\[WARN|FAILOVER|SCOPE/i.test(line)) return 'is-warn';
  if (/\[HUB\]|交付完成|已派发/i.test(line)) return 'is-hub';
  return '';
}

function renderJobDetail(job) {
  const box = $('#jobDetail');
  if (!job) return;
  const [stText, stCls] = JOB_STATUS_LABELS[job.status] || JOB_STATUS_LABELS.queued;
  const canCancel = job.status === 'running' || job.status === 'queued';
  const r = job.deliveryReceipt;
  const changedFiles = r?.changedFiles || job.changedFiles || [];
  const totalAdd = r?.totalAdditions ?? changedFiles.reduce((s, f) => s + (f.additions || 0), 0);
  const totalDel = r?.totalDeletions ?? changedFiles.reduce((s, f) => s + (f.deletions || 0), 0);
  const totalTokens = (job.tokensIn || 0) + (job.tokensOut || 0);

  let tabBody = '';
  if (activeDetailTab === 'summary') {
    const filesHtml = changedFiles.length
      ? `<div class="diff-card">
           <div style="display:flex;justify-content:space-between;align-items:center">
             <strong style="font-size:12.5px">📁 改动文件清单 (${changedFiles.length} 个)</strong>
             <span style="font-family:var(--mono);font-size:12px"><span class="diff-add">+${totalAdd}</span> / <span class="diff-del">-${totalDel}</span></span>
           </div>
           <div class="diff-list">
             ${changedFiles
               .map(
                 (f) => `<div class="diff-row">
                           <span>[${esc(f.status)}] ${esc(f.path)}</span>
                           <span><span class="diff-add">+${f.additions || 0}</span> / <span class="diff-del">-${
                   f.deletions || 0
                 }</span></span>
                         </div>`
               )
               .join('')}
           </div>
         </div>`
      : '';

    const verifyHtml =
      r?.verify && !r.verify.skipped
        ? `<div class="alert-banner ${r.verify.ok ? 'alert-warn' : 'alert-err'}" style="${
            r.verify.ok ? 'background:rgba(16,185,129,0.12);border-color:rgba(16,185,129,0.35);color:#6ee7b7' : ''
          }">
             自动验收：<strong>${r.verify.ok ? '✅ PASS' : `❌ FAIL (exit=${r.verify.exitCode})`}</strong>
             ${
               r.verify.outputSummary
                 ? `<div style="margin-top:4px;font-family:var(--mono);font-size:11px">${esc(r.verify.outputSummary)}</div>`
                 : ''
             }
           </div>`
        : '';

    tabBody = `
      ${verifyHtml}
      <div class="summary-prose">${esc(
        job.resultText || (job.status === 'running' ? '正在执行中，可切到「💻 实时终端直播」观看 AI 实时动作...' : '(无文本产出)')
      )}</div>
      ${filesHtml}
    `;
  } else if (activeDetailTab === 'logs') {
    const lines = job.logs || [];
    tabBody = `
      <div class="log-terminal" id="activeLogBox">
        ${
          lines.length
            ? lines.map((l) => `<div class="log-line ${classifyLogLine(l)}">${esc(l)}</div>`).join('')
            : '<div class="log-line">(等待输出...)</div>'
        }
      </div>
    `;
  } else {
    tabBody = `
      <div class="summary-prose" style="font-family:var(--mono);font-size:12.5px">工作目录：${esc(job.cwd)}\n模型：${esc(
      job.modelUsed || job.model || 'auto'
    )}\n任务模式：${esc(job.mode)} · 类型：${esc(job.taskType)}\n\n——— 原始派活指令 ———\n${esc(job.prompt || '')}</div>
    `;
  }

  box.innerHTML = `
    <div class="hero-banner">
      <div class="hero-top">
        <div>
          <div class="hero-route-bar">
            ${formatCallerBadge(job.caller)}
            <span style="color:var(--muted)">──▶</span>
            <strong>${esc(job.assignedWorkerName || job.assignedWorker || '排队等待分配')}</strong>
            <span class="pill ${stCls}">${stText}</span>
            ${job.batchId ? `<span class="pill pill-muted">批次 ${esc(job.batchId)}</span>` : ''}
          </div>
          <div class="hero-title">${esc(job.title)}</div>
          <div class="worker-id">${esc(job.id)} · 模型 ${esc(job.modelUsed || job.model || 'auto')} · ${esc(
    job.cwd
  )}</div>
        </div>
        ${canCancel ? `<button class="btn btn-danger js-cancel-job" data-id="${esc(job.id)}">⏹ 紧急叫停</button>` : ''}
      </div>

      <div class="hero-kpis">
        <div class="hero-kpi">
          <div class="hero-kpi-k">耗时 / 返修</div>
          <div class="hero-kpi-v">${r ? `${r.durationSec}s` : formatElapsed(job.startedAt)} · ${job.repairs || 0} 轮</div>
        </div>
        <div class="hero-kpi">
          <div class="hero-kpi-k">改动文件与行数</div>
          <div class="hero-kpi-v">${changedFiles.length} 文件 <span style="font-size:11.5px;color:#34d399">+${totalAdd}</span></div>
        </div>
        <div class="hero-kpi">
          <div class="hero-kpi-k">Token 消耗</div>
          <div class="hero-kpi-v">${formatTokens(totalTokens)}</div>
        </div>
        <div class="hero-kpi">
          <div class="hero-kpi-k">估算费用</div>
          <div class="hero-kpi-v">${job.estimatedCostCny > 0 ? `¥${job.estimatedCostCny.toFixed(4)}` : '¥0.00 (免费)'}</div>
        </div>
      </div>
    </div>

    ${job.error ? `<div class="alert-banner alert-err">❌ ${esc(job.error)}</div>` : ''}
    ${
      r?.outOfScopeFiles?.length
        ? `<div class="alert-banner alert-warn">⚠️ 越界改动告警：${esc(r.outOfScopeFiles.join(', '))}</div>`
        : ''
    }

    <div class="detail-tabs">
      <button class="detail-tab ${activeDetailTab === 'summary' ? 'active' : ''}" data-tab="summary">📋 战果与交付</button>
      <button class="detail-tab ${activeDetailTab === 'logs' ? 'active' : ''}" data-tab="logs">💻 实时终端直播 (${(
    job.logs || []
  ).length})</button>
      <button class="detail-tab ${activeDetailTab === 'prompt' ? 'active' : ''}" data-tab="prompt">📝 原始指令</button>
    </div>

    ${tabBody}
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

// 统一委托右侧条目栏 + 浮层内的所有工位操作
async function handleWorkerActionClick(e) {
  const reconnectBtn = e.target.closest('.js-reconnect-one');
  if (reconnectBtn) {
    e.stopPropagation();
    const prev = reconnectBtn.textContent;
    reconnectBtn.disabled = true;
    reconnectBtn.textContent = '🔄 重连中...';
    try {
      await api(`/api/workers/${encodeURIComponent(reconnectBtn.dataset.id)}/reconnect`, { method: 'POST' });
    } catch (err) {
      alert(`重连失败: ${err.message}`);
    } finally {
      reconnectBtn.disabled = false;
      reconnectBtn.textContent = prev;
    }
    return;
  }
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
    e.stopPropagation();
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
    scheduleHidePopover();
  }
}

async function handleWorkerControlChange(e) {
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
}

$('#workersGrid').addEventListener('click', handleWorkerActionClick);
$('#workerPopover').addEventListener('click', handleWorkerActionClick);
$('#workerPopover').addEventListener('change', handleWorkerControlChange);

// 流水线筛选与 Tab 切换
$('#callerFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-btn');
  if (!btn) return;
  callerFilter = btn.dataset.caller;
  document.querySelectorAll('#callerFilter .filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
  if (currentState) renderJobs(currentState.jobs);
});

$('#statusFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-btn');
  if (!btn) return;
  statusFilter = btn.dataset.status;
  document.querySelectorAll('#statusFilter .filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
  if (currentState) renderJobs(currentState.jobs);
});

$('#jobsList').addEventListener('click', (e) => {
  const item = e.target.closest('.job-item');
  if (!item) return;
  selectedJobId = item.dataset.jobId;
  if (currentState) renderJobs(currentState.jobs);
});

$('#jobDetail').addEventListener('click', async (e) => {
  const tab = e.target.closest('.detail-tab');
  if (tab) {
    activeDetailTab = tab.dataset.tab;
    const job = currentState?.jobs?.find((j) => j.id === selectedJobId);
    if (job) renderJobDetail(job);
    return;
  }
  const cancelBtn = e.target.closest('.js-cancel-job');
  if (cancelBtn) {
    await api(`/api/jobs/${encodeURIComponent(cancelBtn.dataset.id)}/cancel`, { method: 'POST' });
  }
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
    activeDetailTab = 'logs';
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

// 每秒更新运行工位秒表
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
    'worker_reconnecting',
    'worker_reconnected',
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
          if (activeDetailTab === 'logs') {
            const logBox = $('#activeLogBox');
            if (logBox) {
              const div = document.createElement('div');
              div.className = `log-line ${classifyLogLine(data.line)}`;
              div.textContent = data.line;
              logBox.appendChild(div);
              logBox.scrollTop = logBox.scrollHeight;
            }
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
