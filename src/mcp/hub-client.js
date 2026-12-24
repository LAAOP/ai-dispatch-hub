import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { locateModernNode } from '../utils/runtime.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

export function getHubBaseUrl() {
  if (process.env.DISPATCH_HUB_URL) {
    return process.env.DISPATCH_HUB_URL.replace(/\/+$/, '');
  }
  const host = process.env.DISPATCH_HUB_HOST || '127.0.0.1';
  const port = process.env.DISPATCH_HUB_PORT || '47890';
  return `http://${host}:${port}`;
}

export async function isHubAlive(baseUrl = getHubBaseUrl()) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const resp = await fetch(`${baseUrl}/api/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return false;
    const data = await resp.json().catch(() => null);
    return Boolean(data && data.ok === true && data.service === 'ai-dispatch-hub');
  } catch {
    return false;
  }
}

/**
 * 确保独立调度中枢已启动：若未运行则以 detached 后台守护模式自动拉起并等待就绪
 */
export async function ensureHubRunning({ baseUrl = getHubBaseUrl(), autoStart = true } = {}) {
  if (await isHubAlive(baseUrl)) return baseUrl;
  if (!autoStart) {
    throw new Error(`调度中枢未运行 (${baseUrl})，请先执行 bin/dispatch-hub.cmd 启动`);
  }

  const nodeBin = locateModernNode();
  const entry = path.join(ROOT_DIR, 'src', 'index.js');
  const child = spawn(nodeBin, [entry], {
    cwd: ROOT_DIR,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env },
  });
  child.unref();

  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    if (await isHubAlive(baseUrl)) return baseUrl;
  }
  throw new Error(`自动拉起调度中枢超时 (${baseUrl})`);
}

export async function hubRequest(pathname, { method = 'GET', body, autoStart = true, timeoutMs = 660_000 } = {}) {
  const baseUrl = await ensureHubRunning({ autoStart });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `Hub API HTTP ${resp.status}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}
