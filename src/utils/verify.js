import { spawnSync } from 'node:child_process';
import { buildChildEnv, redactSecrets } from './runtime.js';

/**
 * 执行任务交付后的自动验收命令（exit 0 即通过）
 */
export function runVerifyCommand(cmd, cwd, timeoutMs = 180000) {
  if (!cmd || !cmd.trim()) {
    return { ok: true, skipped: true, exitCode: 0, output: '(未配置验收命令，跳过)' };
  }
  const res = spawnSync(cmd, {
    cwd,
    env: buildChildEnv(),
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  const output = redactSecrets(`${res.stdout || ''}\n${res.stderr || ''}`.trim());
  if (res.error) {
    return { ok: false, skipped: false, exitCode: -1, output: `验收命令执行异常: ${res.error.message}\n${output}` };
  }
  return {
    ok: res.status === 0,
    skipped: false,
    exitCode: res.status ?? -1,
    output: output.slice(0, 8000),
  };
}

/**
 * 获取当前 Git 工作区脏文件列表（用于范围门禁检查）
 */
export function getGitDirtyFiles(cwd) {
  if (!cwd) return new Set();
  try {
    const res = spawnSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res.status !== 0) return new Set();
    return new Set(
      (res.stdout || '')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.slice(3).trim().replace(/\\/g, '/'))
    );
  } catch {
    return new Set();
  }
}

/**
 * 检测是否在 allowedPrefixes 白名单外修改了无关文件
 */
export function detectOutOfScopeFiles(beforeSet, afterSet, allowedPrefixes = []) {
  if (!Array.isArray(allowedPrefixes) || allowedPrefixes.length === 0) return [];
  const normalizedPrefixes = allowedPrefixes.map((p) => String(p).replace(/\\/g, '/'));
  const newlyTouched = [...afterSet].filter((f) => !beforeSet.has(f));
  return newlyTouched.filter((f) => !normalizedPrefixes.some((prefix) => f.startsWith(prefix)));
}
