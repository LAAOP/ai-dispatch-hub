import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BaseWorkerAdapter } from '../src/adapters/base.js';
import { DispatchHub } from '../src/core/hub.js';
import { createHubHttpServer } from '../src/server/http-server.js';

class DummyWorker extends BaseWorkerAdapter {
  constructor() {
    super({
      id: 'dummy-free',
      name: 'Dummy Free',
      adapter: 'openai-api',
      costTier: 'free',
      capabilities: ['text', 'code'],
      model: 'dummy-v1',
    });
    this.authStatus = 'authenticated';
    this.status = 'idle';
  }
  async execute(job) {
    return { text: `done:${job.prompt}`, modelUsed: 'dummy-v1' };
  }
}

test('MCP Server JSON-RPC 2.0 握手、工具发现与派活联调', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dispatch-mcp-test-'));
  const hub = new DispatchHub({
    rootDir: tmp,
    dataDir: path.join(tmp, 'data'),
    workers: [new DummyWorker()],
    autoProbe: false,
  });
  const server = createHubHttpServer(hub, { publicDir: path.join(process.cwd(), 'public') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const mcpScript = path.resolve(process.cwd(), 'src', 'mcp', 'mcp-server.js');
  const child = spawn(process.execPath, [mcpScript], {
    env: {
      ...process.env,
      DISPATCH_HUB_URL: `http://127.0.0.1:${port}`,
      DISPATCH_MCP_CALLER: 'codex-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const obj = JSON.parse(line);
      if (obj.id !== undefined && responses.has(obj.id)) {
        responses.get(obj.id)(obj);
        responses.delete(obj.id);
      }
    }
  });

  const callRpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC ${method} timeout`)), 8000);
      responses.set(id, (obj) => {
        clearTimeout(timer);
        resolve(obj);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await callRpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'ai-dispatch-hub');

    const list = await callRpc(2, 'tools/list');
    const toolNames = list.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('dispatch_status'));
    assert.ok(toolNames.includes('dispatch_task'));
    assert.ok(toolNames.includes('dispatch_batch'));
    assert.ok(toolNames.includes('dispatch_followup'));
    assert.ok(toolNames.includes('dispatch_set_mode'));

    const modeRes = await callRpc(3, 'tools/call', {
      name: 'dispatch_set_mode',
      arguments: { mode: 'free_only' },
    });
    const modePayload = JSON.parse(modeRes.result.content[0].text);
    assert.equal(modePayload.hub.mode, 'free_only');

    const taskRes = await callRpc(4, 'tools/call', {
      name: 'dispatch_task',
      arguments: { title: '测试单任务', prompt: '写一行测试', wait: true },
    });
    const jobPayload = JSON.parse(taskRes.result.content[0].text);
    assert.equal(jobPayload.status, 'succeeded');
    assert.equal(jobPayload.deliveryReceipt.caller, 'codex-test');
    assert.equal(jobPayload.deliveryReceipt.summaryText, 'done:写一行测试');

    const batchRes = await callRpc(5, 'tools/call', {
      name: 'dispatch_batch',
      arguments: {
        wait: true,
        tasks: [
          { title: '批量1', prompt: 'A' },
          { title: '批量2', prompt: 'B' },
        ],
      },
    });
    const batchPayload = JSON.parse(batchRes.result.content[0].text);
    assert.equal(batchPayload.done, true);
    assert.equal(batchPayload.summary.succeeded, 2);

    const followRes = await callRpc(6, 'tools/call', {
      name: 'dispatch_followup',
      arguments: { jobId: jobPayload.id, prompt: '再补一行注释', wait: true },
    });
    const followPayload = JSON.parse(followRes.result.content[0].text);
    assert.equal(followPayload.status, 'succeeded');
    assert.equal(followPayload.parentJobId, jobPayload.id);
  } finally {
    child.kill();
    server.close();
    await hub.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
