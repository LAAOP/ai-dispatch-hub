/**
 * 拟人化 AI 员工动态工位 SVG 渲染器
 * 为每个 AI 工具渲染专属角色 + 办公桌 + 显示器 + 实时动作动画：
 * - working: 前倾高速敲键盘 + 屏幕代码流脉冲
 * - idle: 靠椅悠闲喝咖啡 + 咖啡热气袅袅 + 自然眨眼
 * - locked: 戴眼罩打盹 + Zzz 气泡（纯免费模式省钱锁）
 * - cooldown / exhausted: 擦汗 / 电量告警闪烁
 * - disconnected / need_login / error: 屏幕红蓝屏告警 + 举牌求重连
 * - disabled: 关灯空工位（已下班）
 */

const PERSONAS = {
  'workbuddy-acp': {
    accent: '#38bdf8',
    hoodie: '#1d4ed8',
    hair: '#0f172a',
    skin: '#fde2c8',
    tag: 'ACP 极客',
    accessory: 'headphones',
  },
  'opencode-cli': {
    accent: '#34d399',
    hoodie: '#047857',
    hair: '#1e293b',
    skin: '#f9d8bc',
    tag: '开源黑客',
    accessory: 'visor',
  },
  'tencent-tokenhub': {
    accent: '#22d3ee',
    hoodie: '#0e7490',
    hair: '#1e1b4b',
    skin: '#fde6ce',
    tag: '算力中枢',
    accessory: 'halo',
  },
  'dsh-headless': {
    accent: '#60a5fa',
    hoodie: '#312e81',
    hair: '#111827',
    skin: '#f6d5b8',
    tag: '深海学者',
    accessory: 'glasses',
  },
  'codex-cli': {
    accent: '#c084fc',
    hoodie: '#6d28d9',
    hair: '#1f2937',
    skin: '#fae0c8',
    tag: '赛博协理',
    accessory: 'visor',
  },
};

function getPersona(worker) {
  return (
    PERSONAS[worker.id] || {
      accent: '#fb923c',
      hoodie: '#9a3412',
      hair: '#1e293b',
      skin: '#fde2c8',
      tag: '扩展工位',
      accessory: 'glasses',
    }
  );
}

/**
 * 将 Worker 运行态映射为拟人化动作状态
 */
export function resolveAvatarMood(worker) {
  if (!worker.enabled) {
    return { mood: 'disabled', bubble: '🌙 已下班休假中', moodClass: 'mood-disabled' };
  }
  if (worker.status === 'running' || worker.activeJobs > 0) {
    const action = worker.activeTaskInfo?.lastAction || '高速敲代码中...';
    return {
      mood: 'working',
      bubble: `⚡ ${action.slice(0, 26)}`,
      moodClass: 'mood-working',
    };
  }
  if (worker.lockedByMode) {
    return { mood: 'locked', bubble: '🔒 纯免费模式省钱小憩中', moodClass: 'mood-locked' };
  }
  if (worker.authStatus === 'need_login' || worker.authStatus === 'invalid_key') {
    return { mood: 'error', bubble: '🔑 令牌失效，需要重登', moodClass: 'mood-error' };
  }
  if (
    worker.status === 'error' ||
    worker.authStatus === 'not_installed' ||
    (worker.adapter === 'workbuddy-acp' && worker.connectionState === 'disconnected' && worker.lastError)
  ) {
    return { mood: 'error', bubble: '🔌 连接断开，点我重连', moodClass: 'mood-error' };
  }
  if (worker.status === 'quota_exhausted') {
    return { mood: 'cooldown', bubble: '🪫 额度耗尽，等待补充', moodClass: 'mood-cooldown' };
  }
  if (worker.status === 'cooldown') {
    return { mood: 'cooldown', bubble: '💦 限流冷却喘口气...', moodClass: 'mood-cooldown' };
  }
  if (worker.connectionState === 'reconnecting') {
    return { mood: 'working', bubble: '🔄 正在重新连线...', moodClass: 'mood-working' };
  }
  return { mood: 'idle', bubble: '☕ 喝咖啡待命，随时派活', moodClass: 'mood-idle' };
}

function renderAccessory(persona, mood) {
  if (mood === 'locked') {
    // 睡眠眼罩
    return `<rect x="106" y="45" width="28" height="8" rx="4" fill="#6366f1" stroke="#a5b4fc" stroke-width="1"/>`;
  }
  if (persona.accessory === 'headphones') {
    return `
      <path d="M101 48 C101 30, 139 30, 139 48" fill="none" stroke="${persona.accent}" stroke-width="3.2" stroke-linecap="round"/>
      <rect x="97" y="44" width="6" height="12" rx="3" fill="${persona.accent}"/>
      <rect x="137" y="44" width="6" height="12" rx="3" fill="${persona.accent}"/>
    `;
  }
  if (persona.accessory === 'visor') {
    return `<rect x="107" y="45" width="26" height="7" rx="3.5" fill="${persona.accent}" opacity="0.88"/>`;
  }
  if (persona.accessory === 'halo') {
    return `<ellipse cx="120" cy="24" rx="14" ry="3.5" fill="none" stroke="${persona.accent}" stroke-width="2" opacity="0.85"/>`;
  }
  // glasses
  return `
    <circle cx="113" cy="49" r="5" fill="none" stroke="${persona.accent}" stroke-width="1.6"/>
    <circle cx="127" cy="49" r="5" fill="none" stroke="${persona.accent}" stroke-width="1.6"/>
    <line x1="118" y1="49" x2="122" y2="49" stroke="${persona.accent}" stroke-width="1.6"/>
  `;
}

function renderScreenContent(mood, accent) {
  if (mood === 'disabled') {
    return `<rect x="26" y="34" width="46" height="32" rx="3" fill="#090d16"/>
            <text x="49" y="53" text-anchor="middle" fill="#475569" font-size="8" font-family="monospace">OFF</text>`;
  }
  if (mood === 'error') {
    return `<rect x="26" y="34" width="46" height="32" rx="3" fill="#3b0a14" class="svg-alert-flash"/>
            <text x="49" y="49" text-anchor="middle" fill="#fca5a5" font-size="9" font-weight="bold" font-family="monospace">ERR</text>
            <text x="49" y="60" text-anchor="middle" fill="#f87171" font-size="7" font-family="monospace">RECONNECT</text>`;
  }
  if (mood === 'working') {
    return `<rect x="26" y="34" width="46" height="32" rx="3" fill="#071a2b"/>
            <rect x="30" y="39" width="24" height="3" rx="1.5" fill="${accent}" class="code-line l1"/>
            <rect x="30" y="45" width="34" height="3" rx="1.5" fill="#34d399" class="code-line l2"/>
            <rect x="30" y="51" width="18" height="3" rx="1.5" fill="#93c5fd" class="code-line l3"/>
            <rect x="30" y="57" width="29" height="3" rx="1.5" fill="${accent}" class="code-line l4"/>`;
  }
  if (mood === 'cooldown') {
    return `<rect x="26" y="34" width="46" height="32" rx="3" fill="#291a07"/>
            <rect x="34" y="45" width="30" height="10" rx="2" fill="none" stroke="#fbbf24" stroke-width="1.5"/>
            <rect x="36" y="47" width="8" height="6" rx="1" fill="#ef4444" class="svg-alert-flash"/>`;
  }
  if (mood === 'locked') {
    return `<rect x="26" y="34" width="46" height="32" rx="3" fill="#13172b"/>
            <text x="49" y="53" text-anchor="middle" fill="#a5b4fc" font-size="11">🔒</text>`;
  }
  // idle 待机屏保
  return `<rect x="26" y="34" width="46" height="32" rx="3" fill="#0b172a"/>
          <path d="M30 52 Q38 43 46 52 T64 52" fill="none" stroke="${accent}" stroke-width="1.8" opacity="0.7" class="idle-wave"/>
          <circle cx="65" cy="40" r="2.2" fill="#10b981"/>`;
}

export function renderWorkerDeskScene(worker, escFn) {
  const persona = getPersona(worker);
  const { mood, bubble, moodClass } = resolveAvatarMood(worker);

  const isDisabled = mood === 'disabled';
  const showCoffee = mood === 'idle';
  const showZzz = mood === 'locked';
  const showSweat = mood === 'cooldown';
  const showHelpFlag = mood === 'error';

  const personSvg = isDisabled
    ? `
      <!-- 空工位 + 下班牌 -->
      <rect x="104" y="64" width="36" height="19" rx="4" fill="#1e293b" stroke="#334155" stroke-width="1.2"/>
      <text x="122" y="77" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-family="sans-serif">已下班</text>
    `
    : `
      <g class="avatar-body ${moodClass}">
        <!-- 靠背椅 -->
        <rect x="100" y="56" width="40" height="32" rx="8" fill="#1e293b" stroke="#334155" stroke-width="1.2"/>
        <!-- 躯干卫衣 -->
        <path d="M101 86 C101 66, 139 66, 139 86 Z" fill="${persona.hoodie}"/>
        <path d="M114 69 L120 77 L126 69" fill="none" stroke="${persona.accent}" stroke-width="2" opacity="0.8"/>
        <!-- 头部 -->
        <circle cx="120" cy="47" r="16" fill="${persona.skin}"/>
        <!-- 头发 -->
        <path d="M104 45 C104 29, 136 29, 136 45 C132 37, 110 37, 104 45 Z" fill="${persona.hair}"/>
        <!-- 眼睛（非睡眠眼罩且非护目镜时显示眨眼） -->
        ${
          mood !== 'locked' && persona.accessory !== 'visor'
            ? `<g class="avatar-eyes">
                 <circle cx="114" cy="49" r="2" fill="#0f172a"/>
                 <circle cx="126" cy="49" r="2" fill="#0f172a"/>
               </g>`
            : ''
        }
        <!-- 嘴巴表情 -->
        ${
          mood === 'working'
            ? `<line x1="117" y1="56" x2="123" y2="56" stroke="#7c2d12" stroke-width="1.6" stroke-linecap="round"/>`
            : mood === 'error'
            ? `<circle cx="120" cy="56" r="2.2" fill="#991b1b"/>`
            : `<path d="M116 55 Q120 59 124 55" fill="none" stroke="#7c2d12" stroke-width="1.5" stroke-linecap="round"/>`
        }
        ${renderAccessory(persona, mood)}
        <!-- 双手动作 -->
        ${
          mood === 'working'
            ? `<circle cx="96" cy="82" r="4.5" fill="${persona.skin}" class="hand-left"/>
               <circle cx="110" cy="82" r="4.5" fill="${persona.skin}" class="hand-right"/>`
            : mood === 'error'
            ? `<line x1="136" y1="74" x2="152" y2="54" stroke="${persona.skin}" stroke-width="4" stroke-linecap="round" class="hand-wave"/>
               <circle cx="152" cy="53" r="4" fill="${persona.skin}" class="hand-wave"/>`
            : `<circle cx="106" cy="80" r="4.2" fill="${persona.skin}"/>
               <circle cx="136" cy="78" r="4.2" fill="${persona.skin}"/>`
        }
      </g>
    `;

  return `
    <div class="desk-stage ${moodClass}">
      <div class="desk-bubble">
        <span class="desk-bubble-text">${escFn(bubble)}</span>
        <span class="desk-role-tag">${escFn(persona.tag)}</span>
      </div>
      <svg class="desk-svg" viewBox="0 0 220 106" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <!-- 环境光晕 -->
        <ellipse cx="110" cy="92" rx="88" ry="9" fill="rgba(0,0,0,0.35)"/>
        ${
          mood === 'working'
            ? `<ellipse cx="60" cy="52" rx="44" ry="28" fill="${persona.accent}" opacity="0.11" class="screen-glow"/>`
            : ''
        }

        <!-- 人物 -->
        ${personSvg}

        <!-- 办公桌面 -->
        <rect x="14" y="84" width="192" height="10" rx="4" fill="#1e293b" stroke="#334155" stroke-width="1.2"/>
        <rect x="26" y="94" width="7" height="10" rx="2" fill="#0f172a"/>
        <rect x="187" y="94" width="7" height="10" rx="2" fill="#0f172a"/>

        <!-- 显示器 -->
        <rect x="22" y="30" width="54" height="40" rx="5" fill="#1e293b" stroke="${
          mood === 'working' ? persona.accent : mood === 'error' ? '#ef4444' : '#334155'
        }" stroke-width="1.6"/>
        ${renderScreenContent(mood, persona.accent)}
        <rect x="44" y="70" width="10" height="11" fill="#334155"/>
        <rect x="35" y="80" width="28" height="4" rx="2" fill="#475569"/>

        <!-- 键盘 -->
        <rect x="82" y="80" width="38" height="4" rx="2" fill="${mood === 'working' ? persona.accent : '#475569'}"/>

        <!-- 咖啡杯 + 袅袅热气（空闲待命） -->
        ${
          showCoffee
            ? `<g class="coffee-group">
                 <rect x="166" y="71" width="13" height="13" rx="2.5" fill="#f8fafc"/>
                 <path d="M179 74 C184 74, 184 81, 179 81" fill="none" stroke="#f8fafc" stroke-width="2"/>
                 <path d="M170 68 Q168 63 171 58" fill="none" stroke="#94a3b8" stroke-width="1.4" stroke-linecap="round" class="steam s1"/>
                 <path d="M175 68 Q177 62 174 56" fill="none" stroke="#94a3b8" stroke-width="1.4" stroke-linecap="round" class="steam s2"/>
               </g>`
            : ''
        }

        <!-- Zzz 睡眠气泡（纯免费锁定） -->
        ${
          showZzz
            ? `<text x="148" y="36" fill="#a5b4fc" font-size="11" font-weight="bold" font-family="monospace" class="zzz-float">Z</text>
               <text x="159" y="27" fill="#818cf8" font-size="14" font-weight="bold" font-family="monospace" class="zzz-float z2">Z</text>`
            : ''
        }

        <!-- 擦汗水滴（冷却/额度耗尽） -->
        ${
          showSweat
            ? `<path d="M142 36 Q146 42 142 46 Q138 42 142 36 Z" fill="#38bdf8" class="sweat-drop"/>`
            : ''
        }

        <!-- 红色重连小旗（断连/401） -->
        ${
          showHelpFlag
            ? `<g class="help-flag">
                 <line x1="158" y1="30" x2="158" y2="55" stroke="#e2e8f0" stroke-width="2"/>
                 <polygon points="158,30 182,36 158,43" fill="#ef4444"/>
               </g>`
            : ''
        }
      </svg>
    </div>
  `;
}


/**
 * 紧凑条目专用迷你动态工位头像（76x60px，保留敲键盘/喝咖啡/打盹/求救动画）
 */
export function renderWorkerMiniAvatar(worker) {
  const persona = getPersona(worker);
  const { mood, moodClass } = resolveAvatarMood(worker);
  const isDisabled = mood === 'disabled';

  const body = isDisabled
    ? `<rect x="20" y="24" width="36" height="18" rx="4" fill="#1e293b" stroke="#334155" stroke-width="1.2"/>
       <text x="38" y="36" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-family="sans-serif">下班</text>`
    : `<g class="avatar-body ${moodClass}">
         <path d="M22 52 C22 36, 54 36, 54 52 Z" fill="${persona.hoodie}"/>
         <circle cx="38" cy="23" r="12" fill="${persona.skin}"/>
         <path d="M26 21 C26 10, 50 10, 50 21 C46 15, 30 15, 26 21 Z" fill="${persona.hair}"/>
         ${
           mood === 'locked'
             ? `<rect x="28" y="21" width="20" height="6" rx="3" fill="#6366f1"/>`
             : `<g class="avatar-eyes">
                  <circle cx="33.5" cy="24" r="1.6" fill="#0f172a"/>
                  <circle cx="42.5" cy="24" r="1.6" fill="#0f172a"/>
                </g>`
         }
         ${
           persona.accessory === 'headphones' && mood !== 'locked'
             ? `<path d="M24 23 C24 9, 52 9, 52 23" fill="none" stroke="${persona.accent}" stroke-width="2.4"/>
                <rect x="21" y="20" width="4.5" height="9" rx="2" fill="${persona.accent}"/>
                <rect x="50.5" y="20" width="4.5" height="9" rx="2" fill="${persona.accent}"/>`
             : persona.accessory === 'halo' && mood !== 'locked'
             ? `<ellipse cx="38" cy="7" rx="10" ry="2.5" fill="none" stroke="${persona.accent}" stroke-width="1.8"/>`
             : ''
         }
         ${
           mood === 'working'
             ? `<circle cx="24" cy="49" r="3.6" fill="${persona.skin}" class="hand-left"/>
                <circle cx="36" cy="49" r="3.6" fill="${persona.skin}" class="hand-right"/>`
             : ''
         }
       </g>`;

  const badgeIcon =
    mood === 'working'
      ? `<rect x="6" y="47" width="24" height="4" rx="2" fill="${persona.accent}" class="code-line l1"/>`
      : mood === 'idle'
      ? `<rect x="56" y="39" width="9" height="10" rx="2" fill="#f8fafc"/>
         <path d="M60 36 Q59 32 61 29" fill="none" stroke="#94a3b8" stroke-width="1.3" class="steam s1"/>`
      : mood === 'locked'
      ? `<text x="53" y="18" fill="#a5b4fc" font-size="10" font-weight="bold" font-family="monospace" class="zzz-float">Z</text>`
      : mood === 'error'
      ? `<circle cx="63" cy="14" r="6" fill="#ef4444" class="svg-alert-flash"/>
         <text x="63" y="17.5" text-anchor="middle" fill="#fff" font-size="9" font-weight="bold">!</text>`
      : mood === 'cooldown'
      ? `<path d="M58 14 Q62 19 58 23 Q54 19 58 14 Z" fill="#38bdf8" class="sweat-drop"/>`
      : '';

  return `
    <div class="mini-avatar-box ${moodClass}">
      <svg viewBox="0 0 76 58" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        ${body}
        <rect x="6" y="51" width="64" height="5" rx="2.5" fill="#1e293b" stroke="#334155" stroke-width="1"/>
        ${badgeIcon}
      </svg>
    </div>
  `;
}
