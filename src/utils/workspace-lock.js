import path from 'node:path';

/**
 * 工作区写锁管理器：
 * 防止两个写代码类 AI 同时修改同一目录（cwd）产生互相覆盖；
 * 只读任务 / 纯文本 API 任务不占用目录写锁，可自由并发。
 */
export class WorkspaceLockManager {
  constructor() {
    /** @type {Map<string, { jobId: string, workerId: string, acquiredAt: number }>} */
    this.locks = new Map();
  }

  normalize(cwd) {
    if (!cwd) return '';
    const resolved = path.resolve(cwd);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  isLocked(cwd) {
    const key = this.normalize(cwd);
    return key ? this.locks.has(key) : false;
  }

  getLock(cwd) {
    const key = this.normalize(cwd);
    return key ? this.locks.get(key) || null : null;
  }

  acquire(cwd, { jobId, workerId }) {
    const key = this.normalize(cwd);
    if (!key) return true;
    if (this.locks.has(key)) return false;
    this.locks.set(key, { jobId, workerId, acquiredAt: Date.now() });
    return true;
  }

  release(cwd, jobId) {
    const key = this.normalize(cwd);
    if (!key) return;
    const current = this.locks.get(key);
    if (!current) return;
    if (!jobId || current.jobId === jobId) {
      this.locks.delete(key);
    }
  }

  snapshot() {
    const out = [];
    for (const [cwd, info] of this.locks.entries()) {
      out.push({ cwd, ...info });
    }
    return out;
  }
}
