#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DispatchHub } from './core/hub.js';
import { createHubHttpServer } from './server/http-server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

async function main() {
  const hub = new DispatchHub({ rootDir: ROOT_DIR, autoProbe: true });
  const server = createHubHttpServer(hub, { publicDir: path.join(ROOT_DIR, 'public') });

  server.listen(hub.port, hub.host, () => {
    console.log(`[ai-dispatch-hub] 调度中枢已启动: http://${hub.host}:${hub.port}`);
    console.log(`[ai-dispatch-hub] 当前模式: ${hub.mode} | 已加载 Worker: ${hub.workers.size} 个`);
  });

  const gracefulExit = async (signal) => {
    console.log(`\n[ai-dispatch-hub] 收到 ${signal}，正在安全关闭所有常驻连接...`);
    server.close();
    await hub.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', () => gracefulExit('SIGINT'));
  process.on('SIGTERM', () => gracefulExit('SIGTERM'));
}

main().catch((err) => {
  console.error(`[ai-dispatch-hub] 启动失败: ${err.message}`);
  process.exit(1);
});
