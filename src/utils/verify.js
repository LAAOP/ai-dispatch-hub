import fs from 'node:fs';
import path from 'node:path';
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
 * 解析 git status --porcelain，返回 Map<filePath, statusCode>
 */
export function getGitStatusMap(cwd) {
  const map = new Map();
  if (!cwd) return map;
  try {
    const res = spawnSync('git', ['status', '--porcelain', '-uall'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res.status !== 0) return map;
    for (const line of (res.stdout || '').split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const code = line.slice(0, 2);
      let filePath = line.slice(3).trim();
      // 处理重命名 "old -> new"
      const arrowIdx = filePath.indexOf(' -> ');
      if (arrowIdx >= 0) filePath = filePath.slice(arrowIdx + 4).trim();
      filePath = filePath.replace(/^"|"$/g, '').replace(/\\/g, '/');
      if (filePath) map.set(filePath, code);
    }
  } catch {
    // ignore non-git
  }
  return map;
}

/**
 * 获取当前 Git 工作区脏文件集合（兼容旧调用）
 */
export function getGitDirtyFiles(cwd) {
  return new Set(getGitStatusMap(cwd).keys());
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

function getGitNumstatMap(cwd) {
  const stats = new Map();
  try {
    const res = spawnSync('git', ['diff', '--numstat'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res.status !== 0) return stats;
    for (const line of (res.stdout || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const add = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
      const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
      const fp = parts.slice(2).join('\t').trim().replace(/\\/g, '/');
      stats.set(fp, { additions: add, deletions: del });
    }
  } catch {
    // ignore
  }
  return stats;
}

function countFileLines(absPath) {
  try {
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return 0;
    const raw = fs.readFileSync(absPath, 'utf8');
    if (!raw) return 0;
    return raw.split(/\r?\n/).length;
  } catch {
    return 0;
  }
}

/**
 * 计算本次任务的结构化文件改动清单（带 +/- 行数统计与白名单越界检测）
 */
export function computeDeliveryDiff(cwd, beforeMap, { allowedPrefixes = [], outputFile = '' } = {}) {
  const afterMap = getGitStatusMap(cwd);
  const numstat = getGitNumstatMap(cwd);
  const beforeKeys = new Set(beforeMap ? beforeMap.keys() : []);
  const afterKeys = new Set(afterMap.keys());

  const changedFiles = [];
  for (const [filePath, code] of afterMap.entries()) {
    const isNewInRun = !beforeKeys.has(filePath);
    const hasNumstat = numstat.has(filePath);
    // 只收集本次新增变脏的文件，或有 diff 变动的已跟踪文件
    if (!isNewInRun && !hasNumstat) continue;

    let status = 'modified';
    if (code.includes('?') || code.includes('A')) status = 'added';
    else if (code.includes('D')) status = 'deleted';

    let additions = 0;
    let deletions = 0;
    if (hasNumstat) {
      additions = numstat.get(filePath).additions;
      deletions = numstat.get(filePath).deletions;
    } else if (status === 'added' && cwd) {
      additions = countFileLines(path.resolve(cwd, filePath));
    }

    changedFiles.push({ path: filePath, status, additions, deletions });
  }

  // 非 Git 目录或纯 API 写盘时，补入 outputFile
  if (outputFile) {
    const absOut = path.isAbsolute(outputFile) ? outputFile : path.resolve(cwd || process.cwd(), outputFile);
    const relOut = cwd ? path.relative(cwd, absOut).replace(/\\/g, '/') : outputFile.replace(/\\/g, '/');
    if (fs.existsSync(absOut) && !changedFiles.some((f) => f.path === relOut)) {
      changedFiles.push({
        path: relOut,
        status: 'added',
        additions: countFileLines(absOut),
        deletions: 0,
      });
    }
  }

  const outOfScopeFiles = detectOutOfScopeFiles(beforeKeys, afterKeys, allowedPrefixes);
  const totalAdditions = changedFiles.reduce((s, f) => s + (f.additions || 0), 0);
  const totalDeletions = changedFiles.reduce((s, f) => s + (f.deletions || 0), 0);

  return {
    changedFiles: changedFiles.slice(0, 60),
    outOfScopeFiles,
    totalAdditions,
    totalDeletions,
  };
}
