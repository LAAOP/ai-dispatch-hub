import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';

const userEnvCache = new Map();

/**
 * 安全读取环境变量（Windows 下若当前进程未继承用户变量，回退查询 User Registry，结果做进程内缓存）
 */
export function readEnvVar(name, { refresh = false } = {}) {
  if (!name) return '';
  if (process.env[name]) return process.env[name];
  if (!refresh && userEnvCache.has(name)) return userEnvCache.get(name);
  if (process.platform !== 'win32') return '';
  try {
    const safeName = String(name).replace(/[^A-Za-z0-9_]/g, '');
    if (!safeName) return '';
    const out = execSync(
      `powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('${safeName}','User')"`,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }
    ).trim();
    userEnvCache.set(name, out);
    return out;
  } catch {
    userEnvCache.set(name, '');
    return '';
  }
}

/**
 * 查找本机可用的最新 Node.js (>=20) 路径
 */
export function locateModernNode() {
  const candidates = [
    process.env.DISPATCH_HUB_NODE,
    process.execPath,
    path.join(
      process.env.LOCALAPPDATA || '',
      'Programs',
      'DeepSeek Harness',
      'resources',
      'runtime',
      'primary-runtime',
      'dependencies',
      'node',
      'bin',
      'node.exe'
    ),
    path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions', '22.23.4-6', 'node.exe'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const res = spawnSync(candidate, ['-v'], { encoding: 'utf8', timeout: 3000 });
      const ver = (res.stdout || '').trim();
      const major = Number.parseInt(ver.replace(/^v/, '').split('.')[0], 10);
      if (major >= 20) return candidate;
    } catch {
      // continue
    }
  }
  return process.execPath;
}

/**
 * 查找 @tencent-ai/codebuddy-code 的 CLI 入口脚本
 */
export function locateCodeBuddyEntry() {
  if (process.env.CODEBUDDY_BIN && fs.existsSync(process.env.CODEBUDDY_BIN)) {
    return { type: 'node-script', path: process.env.CODEBUDDY_BIN };
  }
  const localAppData = process.env.LOCALAPPDATA || '';
  const appData = process.env.APPDATA || '';
  const candidates = [
    path.join(appData, 'npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
    'C:\\zsh\\Develop\\nodejs\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy',
    path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'cli-connector-packages', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return { type: 'node-script', path: c };
  }
  // 扫描 npm-cache/_npx 最新版本
  const npxRoot = path.join(localAppData, 'npm-cache', '_npx');
  if (fs.existsSync(npxRoot)) {
    const found = [];
    for (const d of fs.readdirSync(npxRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const bin = path.join(npxRoot, d.name, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
      if (fs.existsSync(bin)) {
        try {
          found.push({ bin, mtime: fs.statSync(bin).mtimeMs });
        } catch {
          // ignore
        }
      }
    }
    found.sort((a, b) => b.mtime - a.mtime);
    if (found.length) return { type: 'node-script', path: found[0].bin };
  }
  return null;
}

/**
 * 查找 DSH (DeepSeek Harness) 命令行入口
 */
export function locateDshCmd() {
  if (process.env.DSH_BIN && fs.existsSync(process.env.DSH_BIN)) return process.env.DSH_BIN;
  const localAppData = process.env.LOCALAPPDATA || '';
  const bundled = path.join(
    localAppData,
    'Programs',
    'DeepSeek Harness',
    'resources',
    'runtime',
    'cli',
    'bin',
    'dsh.cmd'
  );
  if (fs.existsSync(bundled)) return bundled;
  const globalCmd = path.join(process.env.APPDATA || '', 'npm', 'dsh.cmd');
  if (fs.existsSync(globalCmd)) return globalCmd;
  return null;
}

/**
 * 查找 Codex CLI (.cmd 优先，规避 Windows PowerShell ExecutionPolicy 限制)
 */
export function locateCodexCmd() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  const globalCmd = path.join(process.env.APPDATA || '', 'npm', 'codex.cmd');
  if (fs.existsSync(globalCmd)) return globalCmd;
  return null;
}

/**
 * 查找 OpenCode CLI 可执行文件（优先桌面端内置 opencode-cli.exe）
 */
export function locateOpenCodeBin() {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) return process.env.OPENCODE_BIN;
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(localAppData, 'Programs', 'ai.opencode.desktop', 'opencode-cli.exe'),
    path.join(process.env.APPDATA || '', 'npm', 'opencode.cmd'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * 构造子进程安全环境变量（自动前置新版 Node PATH、规避 Git Bash 检测与代理风控）
 */
export function buildChildEnv(extra = {}) {
  const modernNode = locateModernNode();
  const nodeDir = path.dirname(modernNode);
  const env = {
    ...process.env,
    PATH: `${nodeDir}${path.delimiter}${process.env.PATH || ''}`,
    CODEBUDDY_SKIP_GIT_BASH_CHECK: '1',
    NO_PROXY: 'copilot.tencent.com,*.tencent.com,127.0.0.1,localhost',
    no_proxy: 'copilot.tencent.com,*.tencent.com,127.0.0.1,localhost',
    ...extra,
  };
  if (!env.DEEPSEEK_API_KEY) {
    const userKey = readEnvVar('DEEPSEEK_API_KEY');
    if (userKey) env.DEEPSEEK_API_KEY = userKey;
  }
  return env;
}

/**
 * 检测 Windows 桌面端进程是否在运行（例如检测 WorkBuddy.exe 防止同账号双端互踢）
 */
export function isWindowsProcessRunning(imageName) {
  if (process.platform !== 'win32') return false;
  try {
    const res = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/NH'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    return (res.stdout || '').toLowerCase().includes(imageName.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 读取 DSH 本地消费缓存 ~/.dsh/.dshw-usage.json（只读非敏感数据）
 */
export function readDshLocalUsage() {
  try {
    const p = path.join(os.homedir(), '.dsh', '.dshw-usage.json');
    if (!fs.existsSync(p)) return null;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return {
      date: data.date || null,
      lastBalance: typeof data.lastBalance === 'number' ? data.lastBalance : null,
      todayUsage: typeof data.todayUsage === 'number' ? data.todayUsage : null,
    };
  } catch {
    return null;
  }
}

/**
 * 查询 DeepSeek 官方余额 API（区分 granted_balance 赠送免费额度 与 topped_up_balance 充值余额）
 */
export async function fetchDeepSeekBalance({ apiKey, balanceUrl = 'https://api.deepseek.com/user/balance' }) {
  if (!apiKey) {
    return { ok: false, error: 'missing_api_key' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(balanceUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, authFailed: true, status: resp.status, error: `HTTP ${resp.status} 认证失败` };
    }
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];
    // 优先取 CNY，否则取第一项
    const preferred = infos.find((b) => b.currency === 'CNY') || infos[0] || null;
    const totalBalance = preferred ? Number.parseFloat(preferred.total_balance || '0') : 0;
    const grantedBalance = preferred ? Number.parseFloat(preferred.granted_balance || '0') : 0;
    const toppedUpBalance = preferred ? Number.parseFloat(preferred.topped_up_balance || '0') : 0;
    return {
      ok: true,
      isAvailable: Boolean(data.is_available),
      currency: preferred?.currency || 'CNY',
      totalBalance: Number.isFinite(totalBalance) ? totalBalance : 0,
      grantedBalance: Number.isFinite(grantedBalance) ? grantedBalance : 0,
      toppedUpBalance: Number.isFinite(toppedUpBalance) ? toppedUpBalance : 0,
      rawCurrencies: infos.map((b) => ({
        currency: b.currency,
        total: Number.parseFloat(b.total_balance || '0') || 0,
        granted: Number.parseFloat(b.granted_balance || '0') || 0,
        toppedUp: Number.parseFloat(b.topped_up_balance || '0') || 0,
      })),
    };
  } catch (err) {
    return { ok: false, error: err?.name === 'AbortError' ? '余额查询超时' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 脱敏字符串（绝不把任何 sk- / Bearer token 泄露到日志或 UI）
 */
export function redactSecrets(text) {
  if (!text) return '';
  return String(text)
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, 'sk-***REDACTED***')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer ***REDACTED***');
}
